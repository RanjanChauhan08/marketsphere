/** Support desk: order lookup, cases and disputes, refunds within policy and review moderation. */
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { idempotencyKey, idParams, reason, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { orderDetail } from '../orders/service.js';
import { requestRefund } from '../orders/refunds.js';
import { refreshRating } from '../reviews/service.js';
import { addMessage, caseDetail, setCaseStatus } from './service.js';

export const supportRoutes = Router();

/** Find orders by number or customer email. Results show minimal customer details. */
supportRoutes.get(
  '/orders',
  requirePermission('orders:read_any'),
  validate({ query: z.object({ q: z.string().trim().min(2).max(120) }) }),
  async (req, res) => {
    const q = (req.valid.query as { q: string }).q;
    const { rows } = await pool.query(
      `SELECT o.id, o.number, o.status, o.total_cents::int, o.created_at, u.full_name AS customer_name, u.email AS customer_email
         FROM orders o JOIN users u ON u.id = o.customer_id WHERE o.number = upper($1) OR u.email = lower($1) ORDER BY o.created_at DESC LIMIT 50`,
      [q],
    );
    sendData(res, rows);
  },
);

supportRoutes.get('/orders/:id', requirePermission('orders:read_any'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await orderDetail(actor(req), (req.valid.params as { id: string }).id));
});

const refundSchema = z.object({ amountCents: z.coerce.number().int().positive(), reason, orderItemId: uuid.optional() });

/** Goodwill/partial refunds. Capped at what is still refundable; Idempotency-Key required so a retry cannot refund twice. */
supportRoutes.post(
  '/orders/:id/refunds',
  requirePermission('refunds:issue'),
  validate({ params: idParams, body: refundSchema }),
  async (req, res) => {
    const key = idempotencyKey.safeParse(req.header('idempotency-key'));
    if (!key.success) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.');
    const a = actor(req);
    const b = req.valid.body as z.infer<typeof refundSchema>;
    const orderId = (req.valid.params as { id: string }).id;
    const result = await withTransaction(async (db) => {
      let sellerId: string | undefined;
      if (b.orderItemId) {
        const it = await db.query<{ seller_id: string }>('SELECT seller_id FROM order_items WHERE id = $1 AND order_id = $2', [
          b.orderItemId,
          orderId,
        ]);
        if (!it.rows[0]) throw notFound('Order item');
        sellerId = it.rows[0].seller_id;
      }
      return requestRefund(db, a, {
        orderId,
        amountCents: b.amountCents,
        reason: b.reason,
        idempotencyKey: `support-${key.data}`,
        orderItemId: b.orderItemId,
        sellerId,
      });
    });
    sendData(res, result.refund, result.replayed ? 200 : 201);
  },
);

supportRoutes.get(
  '/cases',
  requirePermission('support:handle'),
  validate({
    query: z.object({
      status: z.enum(['open', 'waiting_customer', 'escalated', 'resolved']).optional(),
      kind: z.string().max(20).optional(),
    }),
  }),
  async (req, res) => {
    const q = req.valid.query as { status?: string; kind?: string };
    const { rows } = await pool.query(
      `SELECT c.id, c.number, c.kind, c.subject, c.status, c.created_at, c.updated_at, o.number AS order_number, u.full_name AS customer_name, a.full_name AS assignee
         FROM support_cases c JOIN users u ON u.id = c.customer_id LEFT JOIN orders o ON o.id = c.order_id LEFT JOIN users a ON a.id = c.assigned_to
        WHERE ($1::text IS NULL OR c.status = $1) AND ($2::text IS NULL OR c.kind = $2) ORDER BY c.updated_at DESC LIMIT 200`,
      [q.status ?? null, q.kind ?? null],
    );
    sendData(res, rows);
  },
);

supportRoutes.get('/cases/:id', requirePermission('support:handle'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await caseDetail(actor(req), (req.valid.params as { id: string }).id));
});

supportRoutes.post(
  '/cases/:id/messages',
  requirePermission('support:handle'),
  validate({ params: idParams, body: z.object({ body: z.string().trim().min(1).max(2000), internal: z.boolean().default(false) }) }),
  async (req, res) => {
    const a = actor(req);
    const b = req.valid.body as { body: string; internal: boolean };
    await addMessage(a, (req.valid.params as { id: string }).id, b.body, b.internal);
    sendData(res, await caseDetail(a, (req.valid.params as { id: string }).id), 201);
  },
);

supportRoutes.post(
  '/cases/:id/status',
  requirePermission('support:handle'),
  validate({
    params: idParams,
    body: z.object({
      status: z.enum(['open', 'waiting_customer', 'escalated', 'resolved']),
      resolution: z.string().trim().max(1000).optional(),
    }),
  }),
  async (req, res) => {
    const a = actor(req);
    const b = req.valid.body as { status: string; resolution?: string };
    const c = await caseDetail(a, (req.valid.params as { id: string }).id);
    // Disputes are decided by an administrator (who can also refund); agents escalate them.
    if (c.kind === 'dispute' && b.status === 'resolved' && a.role !== 'marketplace_admin')
      throw new AppError(403, 'ADMIN_DECISION_REQUIRED', 'Disputes are resolved by a marketplace administrator.');
    await setCaseStatus(a, c.id, b.status, b.resolution);
    sendData(res, await caseDetail(a, c.id));
  },
);

supportRoutes.get('/reviews', requirePermission('reviews:moderate'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, r.rating, r.title, r.body, r.status, r.moderation_note, r.created_at, p.title AS product_title, u.full_name AS author
       FROM reviews r JOIN products p ON p.id = r.product_id JOIN users u ON u.id = r.customer_id ORDER BY r.created_at DESC LIMIT 200`,
  );
  sendData(res, rows);
});

supportRoutes.post(
  '/reviews/:id/moderate',
  requirePermission('reviews:moderate'),
  validate({ params: idParams, body: z.object({ status: z.enum(['published', 'hidden']), note: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    const a = actor(req);
    const b = req.valid.body as { status: string; note: string };
    const id = (req.valid.params as { id: string }).id;
    const row = await withTransaction(async (db) => {
      const { rows } = await db.query('UPDATE reviews SET status = $2, moderation_note = $3 WHERE id = $1 RETURNING *', [
        id,
        b.status,
        b.note,
      ]);
      if (!rows[0]) throw notFound('Review');
      await refreshRating(db, rows[0].product_id);
      await recordAudit(db, a, { action: `review.${b.status}`, entityType: 'review', entityId: id, after: b });
      return rows[0];
    });
    sendData(res, row);
  },
);
