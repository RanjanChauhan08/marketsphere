/** Customer-only actions beyond cart and orders: returns, reviews, support cases and recommendations. */
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { idParams, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { recommendForUser } from '../recommendations/service.js';
import { requestReturn, RETURN_REASONS, returnsForCustomer } from '../returns/service.js';
import { refreshRating } from '../reviews/service.js';
import { addMessage, caseDetail } from '../support/service.js';

export const customerRoutes = Router();

export const returnSchema = z.object({
  orderItemId: uuid,
  quantity: z.coerce.number().int().min(1).max(10),
  reason: z.enum(RETURN_REASONS),
  details: z.string().trim().max(1000).optional(),
});

customerRoutes.post('/returns', requirePermission('returns:request'), validate({ body: returnSchema }), async (req, res) => {
  sendData(res, await requestReturn(actor(req), req.valid.body as z.infer<typeof returnSchema>), 201);
});
customerRoutes.get('/returns', requirePermission('returns:request'), async (req, res) => {
  sendData(res, await returnsForCustomer(req.auth!.userId));
});

export const reviewSchema = z.object({
  orderItemId: uuid,
  rating: z.coerce.number().int().min(1, 'Choose 1–5 stars.').max(5, 'Choose 1–5 stars.'),
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(10, 'Write at least 10 characters.').max(2000),
});

/** Verified reviews only: the item must be the customer's own and delivered; one review per purchased item. */
customerRoutes.post(
  '/reviews',
  requirePermission('reviews:write'),
  rateLimit({ name: 'reviews', max: 10, windowSeconds: 3600, key: (req) => req.auth?.userId ?? 'x' }),
  validate({ body: reviewSchema }),
  async (req, res) => {
    const a = actor(req);
    const b = req.valid.body as z.infer<typeof reviewSchema>;
    const review = await withTransaction(async (db) => {
      const { rows } = await db.query(
        `SELECT oi.id, k.product_id, o.customer_id,
                EXISTS (SELECT 1 FROM shipment_items si JOIN shipments sh ON sh.id = si.shipment_id WHERE si.order_item_id = oi.id AND sh.status = 'delivered') AS delivered
           FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN skus k ON k.id = oi.sku_id WHERE oi.id = $1`,
        [b.orderItemId],
      );
      const item = rows[0];
      if (!item || item.customer_id !== a.actorId) throw notFound('Order item');
      if (!item.delivered) throw conflict('NOT_DELIVERED', 'You can review an item once it has been delivered.');
      const { rows: created } = await db.query(
        `INSERT INTO reviews (product_id, order_item_id, customer_id, rating, title, body) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (order_item_id) DO NOTHING RETURNING *`,
        [item.product_id, item.id, a.actorId, b.rating, b.title, b.body],
      );
      if (!created[0]) throw conflict('ALREADY_REVIEWED', 'You have already reviewed this purchase.');
      await refreshRating(db, item.product_id);
      await recordAudit(db, a, { action: 'review.created', entityType: 'review', entityId: created[0].id });
      return created[0];
    });
    sendData(res, review, 201);
  },
);

customerRoutes.get(
  '/recommendations',
  requirePermission('orders:read_own'),
  validate({ query: z.object({ limit: z.coerce.number().int().min(1).max(12).default(8) }) }),
  async (req, res) => {
    sendData(res, await recommendForUser(req.auth!.userId, (req.valid.query as { limit: number }).limit));
  },
);

// ------------------------------------------------------------------ support cases (customer side)
export const caseSchema = z.object({
  kind: z.enum(['question', 'delivery', 'refund', 'dispute']),
  orderId: uuid.optional(),
  subject: z.string().trim().min(3).max(140),
  message: z.string().trim().min(5).max(2000),
});

customerRoutes.post(
  '/support/cases',
  requirePermission('support:open'),
  rateLimit({ name: 'cases', max: 10, windowSeconds: 3600, key: (req) => req.auth?.userId ?? 'x' }),
  validate({ body: caseSchema }),
  async (req, res) => {
    const a = actor(req);
    const b = req.valid.body as z.infer<typeof caseSchema>;
    if (b.kind === 'dispute' && !b.orderId)
      throw new AppError(400, 'VALIDATION_ERROR', 'A dispute must be about an order.', { fields: { orderId: ['Choose the order.'] } });
    const id = await withTransaction(async (db) => {
      let sellerId: string | null = null;
      if (b.orderId) {
        const o = await db.query<{ customer_id: string; seller_id: string | null }>(
          `SELECT o.customer_id, (SELECT seller_id FROM seller_orders WHERE order_id = o.id ORDER BY created_at LIMIT 1) AS seller_id FROM orders o WHERE o.id = $1`,
          [b.orderId],
        );
        if (!o.rows[0] || o.rows[0].customer_id !== a.actorId) throw notFound('Order');
        sellerId = o.rows[0].seller_id;
      }
      const c = await db.query<{ id: string }>(
        `INSERT INTO support_cases (kind, order_id, customer_id, seller_id, subject, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [b.kind, b.orderId ?? null, a.actorId, sellerId, b.subject, b.kind === 'dispute' ? 'escalated' : 'open'],
      );
      await db.query('INSERT INTO support_messages (case_id, author_id, body) VALUES ($1, $2, $3)', [c.rows[0]!.id, a.actorId, b.message]);
      return c.rows[0]!.id;
    });
    sendData(res, await caseDetail(a, id), 201);
  },
);

customerRoutes.get('/support/cases', requirePermission('support:open'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.number, c.kind, c.subject, c.status, c.created_at, c.updated_at, o.number AS order_number
       FROM support_cases c LEFT JOIN orders o ON o.id = c.order_id WHERE c.customer_id = $1 ORDER BY c.updated_at DESC LIMIT 100`,
    [req.auth!.userId],
  );
  sendData(res, rows);
});

customerRoutes.get('/support/cases/:id', requirePermission('support:open'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await caseDetail(actor(req), (req.valid.params as { id: string }).id));
});

customerRoutes.post(
  '/support/cases/:id/messages',
  requirePermission('support:open'),
  validate({ params: idParams, body: z.object({ body: z.string().trim().min(1).max(2000) }) }),
  async (req, res) => {
    const a = actor(req);
    await addMessage(a, (req.valid.params as { id: string }).id, (req.valid.body as { body: string }).body, false);
    sendData(res, await caseDetail(a, (req.valid.params as { id: string }).id), 201);
  },
);
