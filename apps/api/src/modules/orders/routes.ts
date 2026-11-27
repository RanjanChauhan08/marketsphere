import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData, sendPage } from '../../lib/http.js';
import { visibleOrder } from '../../lib/ownership.js';
import { decodeCursor, pageQuerySchema, paginate } from '../../lib/pagination.js';
import { address, idempotencyKey, idParams, reason } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { cancelOrder, checkout, orderDetail, payOrder } from './service.js';

export const orderRoutes = Router();

const requireKey = (header: string | undefined) => {
  const parsed = idempotencyKey.safeParse(header);
  if (!parsed.success)
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8–100 letters, digits, - or _).');
  return parsed.data;
};

export const checkoutSchema = z.object({
  address,
  discountCode: z.string().trim().max(20).optional(),
  expectedTotalCents: z.coerce.number().int().positive().optional(),
});

/** Place the order: prices re-checked on the server, stock reserved, payment intent created. */
orderRoutes.post(
  '/checkout',
  requirePermission('orders:place'),
  rateLimit({ name: 'checkout', max: 20, windowSeconds: 60, key: (req) => req.auth?.userId ?? req.ip ?? 'x' }),
  validate({ body: checkoutSchema }),
  async (req, res) => {
    const key = requireKey(req.header('idempotency-key'));
    const result = await checkout(actor(req), key, req.valid.body as z.infer<typeof checkoutSchema>);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    sendData(res, result.order, result.replayed ? 200 : 201);
  },
);

const statusFilter = z.enum(['pending_payment', 'paid', 'completed', 'cancelled']).optional();

orderRoutes.get('/orders', validate({ query: pageQuerySchema.extend({ status: statusFilter }) }), async (req, res) => {
  const a = actor(req);
  if (a.role !== 'customer') throw notFound('Order');
  const { limit, cursor, status } = req.valid.query as { limit: number; cursor?: string; status?: string };
  const c = decodeCursor(cursor);
  const { rows } = await pool.query(
    `SELECT o.id, o.number, o.status, o.total_cents::int, o.created_at, o.created_at::text AS cursor_ts,
            (SELECT count(*)::int FROM order_items WHERE order_id = o.id) AS item_count
       FROM orders o WHERE o.customer_id = $1 AND ($2::text IS NULL OR o.status = $2)
        AND ($3::timestamptz IS NULL OR (o.created_at, o.id) < ($3::timestamptz, $4::uuid))
      ORDER BY o.created_at DESC, o.id DESC LIMIT $5`,
    [a.actorId, status ?? null, c?.createdAt ?? null, c?.id ?? null, limit + 1],
  );
  const page = paginate(rows, limit);
  sendPage(res, page.items, page.nextCursor);
});

orderRoutes.get('/orders/:id', validate({ params: idParams }), async (req, res) => {
  sendData(res, await orderDetail(actor(req), (req.valid.params as { id: string }).id));
});

const cardSchema = z.object({
  cardNumber: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^\d{16}$/, 'Enter the 16-digit test card number.')),
  expMonth: z.coerce.number().int().min(1).max(12),
  expYear: z.coerce.number().int().min(2025).max(2100),
  cvc: z.string().regex(/^\d{3,4}$/, 'Enter 3 or 4 digits.'),
});

/** Sandbox card payment. The card details are passed to the sandbox provider and never stored or logged. */
orderRoutes.post(
  '/orders/:id/pay',
  requirePermission('orders:place'),
  rateLimit({ name: 'pay', max: 10, windowSeconds: 60, key: (req) => req.auth?.userId ?? 'x' }),
  validate({ params: idParams, body: cardSchema }),
  async (req, res) => {
    const key = requireKey(req.header('idempotency-key'));
    const b = req.valid.body as z.infer<typeof cardSchema>;
    sendData(
      res,
      await payOrder(
        actor(req),
        (req.valid.params as { id: string }).id,
        { number: b.cardNumber, expMonth: b.expMonth, expYear: b.expYear, cvc: b.cvc },
        key,
      ),
    );
  },
);

/** Customer cancels an unpaid order, or a paid one before anything has shipped (full refund). */
orderRoutes.post('/orders/:id/cancel', validate({ params: idParams, body: z.object({ reason }) }), async (req, res) => {
  const a = actor(req);
  const id = (req.valid.params as { id: string }).id;
  const order = await visibleOrder(pool, a, id);
  if (a.role === 'customer' && order.customer_id !== a.actorId) throw notFound('Order');
  if (!['customer', 'support_agent', 'marketplace_admin'].includes(a.role)) throw notFound('Order');
  await withTransaction((db) => cancelOrder(db, a, id, (req.valid.body as { reason: string }).reason));
  sendData(res, await orderDetail(a, id));
});
