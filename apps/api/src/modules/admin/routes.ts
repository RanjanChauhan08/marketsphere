/**
 * Marketplace administration: seller onboarding decisions and commissions, categories, platform
 * discounts, disputes, settlements, operator accounts, audit trail, webhooks, failed jobs and reports.
 */
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { randomToken } from '../../lib/crypto.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData, sendPage } from '../../lib/http.js';
import { queueNotification } from '../../lib/notify.js';
import { decodeCursor, pageQuerySchema, paginate } from '../../lib/pagination.js';
import { OPERATOR_ROLES, permissionMatrix, ROLES } from '../../lib/permissions.js';
import { assertTransition, SELLER } from '../../lib/state.js';
import { idParams, isoDate, phone, slug, uuid } from '../../lib/validation.js';
import { retryFailedJob } from '../../jobs/failed-jobs.js';
import { requirePermission, requireRecentReauth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { bumpCatalogVersion } from '../catalog/cache.js';
import { requestRefund } from '../orders/refunds.js';
import { createDiscount, discountSchema } from '../seller/catalog.js';
import { advanceSettlement, generateSettlements } from '../settlements/service.js';
import { setCaseStatus } from '../support/service.js';
import { receiveEvent } from '../webhooks/routes.js';

export const adminRoutes = Router();

adminRoutes.get('/permissions', requirePermission('users:manage'), (_req, res) =>
  sendData(res, { roles: ROLES, permissions: permissionMatrix() }),
);

// ------------------------------------------------------------------ sellers
adminRoutes.get(
  '/sellers',
  requirePermission('sellers:manage'),
  validate({ query: z.object({ status: z.enum(['pending', 'approved', 'suspended', 'rejected']).optional() }) }),
  async (req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.legal_name, s.display_name, s.slug, s.gstin, s.support_email, s.status, s.status_reason, s.commission_rate_bps, s.version, s.created_at, s.approved_at,
              u.email AS owner_email, (SELECT count(*)::int FROM products p WHERE p.seller_id = s.id AND p.status = 'active') AS active_products
         FROM sellers s JOIN users u ON u.id = s.owner_user_id WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.created_at DESC`,
      [(req.valid.query as { status?: string }).status ?? null],
    );
    sendData(res, rows);
  },
);

const sellerDecision = z.object({
  status: z.enum(['approved', 'rejected', 'suspended']),
  reason: z.string().trim().max(300).optional(),
  commissionRateBps: z.coerce.number().int().min(0).max(5000).optional(),
});

/** Approve / reject / suspend a seller. Suspension hides their products at once (search cache invalidated). */
adminRoutes.post(
  '/sellers/:id/status',
  requirePermission('sellers:manage'),
  validate({ params: idParams, body: sellerDecision }),
  async (req, res) => {
    const a = actor(req);
    const id = (req.valid.params as { id: string }).id;
    const b = req.valid.body as z.infer<typeof sellerDecision>;
    if (b.status !== 'approved' && !b.reason)
      throw new AppError(400, 'VALIDATION_ERROR', 'Give a reason.', { fields: { reason: ['Required.'] } });
    const row = await withTransaction(async (db) => {
      const { rows } = await db.query('SELECT * FROM sellers WHERE id = $1 FOR UPDATE', [id]);
      const s = rows[0];
      if (!s) throw notFound('Seller');
      assertTransition(SELLER, 'seller', s.status, b.status);
      const { rows: upd } = await db.query(
        `UPDATE sellers SET status = $2, status_reason = $3, commission_rate_bps = coalesce($4, commission_rate_bps),
              approved_at = CASE WHEN $2 = 'approved' THEN coalesce(approved_at, now()) ELSE approved_at END, version = version + 1, updated_at = now()
        WHERE id = $1 RETURNING *`,
        [id, b.status, b.reason ?? null, b.commissionRateBps ?? null],
      );
      await recordAudit(db, a, {
        action: `seller.${b.status}`,
        entityType: 'seller',
        entityId: id,
        sellerId: id,
        before: { status: s.status },
        after: b,
      });
      await queueNotification(db, {
        userId: s.owner_user_id,
        template: `seller.${b.status}`,
        subject: `Your seller account is ${b.status}`,
        body: b.status === 'approved' ? 'Welcome to MarketSphere! You can now publish products.' : `Reason: ${b.reason}`,
        dedupeKey: `seller-status:${id}:${upd[0].version}`,
      });
      return upd[0];
    });
    await bumpCatalogVersion();
    sendData(res, row);
  },
);

adminRoutes.patch(
  '/sellers/:id/commission',
  requirePermission('sellers:manage'),
  validate({ params: idParams, body: z.object({ commissionRateBps: z.coerce.number().int().min(0).max(5000) }) }),
  async (req, res) => {
    const a = actor(req);
    const id = (req.valid.params as { id: string }).id;
    const rate = (req.valid.body as { commissionRateBps: number }).commissionRateBps;
    const row = await withTransaction(async (db) => {
      const { rows } = await db.query('SELECT commission_rate_bps FROM sellers WHERE id = $1 FOR UPDATE', [id]);
      if (!rows[0]) throw notFound('Seller');
      const upd = await db.query(
        'UPDATE sellers SET commission_rate_bps = $2, updated_at = now() WHERE id = $1 RETURNING id, commission_rate_bps',
        [id, rate],
      );
      await recordAudit(db, a, {
        action: 'seller.commission_changed',
        entityType: 'seller',
        entityId: id,
        sellerId: id,
        before: rows[0],
        after: { commission_rate_bps: rate },
      });
      return upd.rows[0];
    });
    sendData(res, row);
  },
);

// ------------------------------------------------------------------ categories
adminRoutes.post(
  '/categories',
  requirePermission('categories:manage'),
  validate({
    body: z.object({
      name: z.string().trim().min(2).max(60),
      slug,
      parentId: uuid.optional(),
      commissionRateBps: z.coerce.number().int().min(0).max(5000).optional(),
    }),
  }),
  async (req, res) => {
    const b = req.valid.body as { name: string; slug: string; parentId?: string; commissionRateBps?: number };
    const { rows } = await pool.query(
      'INSERT INTO categories (name, slug, parent_id, commission_rate_bps) VALUES ($1, $2, $3, $4) RETURNING *',
      [b.name, b.slug, b.parentId ?? null, b.commissionRateBps ?? null],
    );
    await recordAudit(pool, actor(req), { action: 'category.created', entityType: 'category', entityId: rows[0].id, after: b });
    sendData(res, rows[0], 201);
  },
);

// ------------------------------------------------------------------ platform discounts
adminRoutes.get('/discounts', requirePermission('discounts:manage_platform'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT d.*, s.display_name AS seller_name FROM discounts d LEFT JOIN sellers s ON s.id = d.seller_id ORDER BY d.created_at DESC LIMIT 200`,
  );
  sendData(res, rows);
});
adminRoutes.post('/discounts', requirePermission('discounts:manage_platform'), validate({ body: discountSchema }), async (req, res) => {
  sendData(res, await createDiscount(actor(req), null, req.valid.body as z.infer<typeof discountSchema>), 201);
});
adminRoutes.post(
  '/discounts/:id/deactivate',
  requirePermission('discounts:manage_platform'),
  validate({ params: idParams }),
  async (req, res) => {
    const { rows } = await pool.query('UPDATE discounts SET active = false WHERE id = $1 RETURNING *', [
      (req.valid.params as { id: string }).id,
    ]);
    if (!rows[0]) throw notFound('Discount');
    await recordAudit(pool, actor(req), { action: 'discount.deactivated', entityType: 'discount', entityId: rows[0].id });
    sendData(res, rows[0]);
  },
);

// ------------------------------------------------------------------ disputes
const disputeDecision = z.object({
  resolution: z.string().trim().min(5).max(1000),
  refundCents: z.coerce.number().int().min(0).default(0),
});

/** Resolve a dispute; optionally refund (capped at what is still refundable, idempotent per case). */
adminRoutes.post(
  '/disputes/:id/resolve',
  requirePermission('disputes:resolve'),
  validate({ params: idParams, body: disputeDecision }),
  async (req, res) => {
    const a = actor(req);
    const id = (req.valid.params as { id: string }).id;
    const b = req.valid.body as z.infer<typeof disputeDecision>;
    const c = await pool.query(`SELECT * FROM support_cases WHERE id = $1 AND kind = 'dispute'`, [id]);
    if (!c.rows[0]) throw notFound('Dispute');
    let refund = null;
    if (b.refundCents > 0)
      refund = (
        await withTransaction((db) =>
          requestRefund(db, a, {
            orderId: c.rows[0].order_id,
            amountCents: b.refundCents,
            reason: `Dispute ${c.rows[0].number}`,
            idempotencyKey: `dispute-${id}`,
          }),
        )
      ).refund;
    if (c.rows[0].status !== 'resolved') await setCaseStatus(a, id, 'resolved', b.resolution);
    sendData(res, { caseId: id, refund });
  },
);

// ------------------------------------------------------------------ settlements
adminRoutes.get('/settlements', requirePermission('settlements:manage'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT st.id, st.period_start, st.period_end, st.gross_cents::int, st.commission_cents::int, st.refunds_cents::int, st.net_cents::int, st.status, st.paid_reference,
            s.display_name AS seller_name FROM settlements st JOIN sellers s ON s.id = st.seller_id ORDER BY st.period_start DESC, s.display_name LIMIT 200`,
  );
  sendData(res, rows);
});
adminRoutes.post(
  '/settlements/generate',
  requirePermission('settlements:manage'),
  validate({ body: z.object({ periodStart: isoDate, periodEnd: isoDate }) }),
  async (req, res) => {
    const b = req.valid.body as { periodStart: string; periodEnd: string };
    sendData(res, await generateSettlements(actor(req), b.periodStart, b.periodEnd), 201);
  },
);
adminRoutes.post('/settlements/:id/approve', requirePermission('settlements:manage'), validate({ params: idParams }), async (req, res) =>
  sendData(res, await advanceSettlement(actor(req), (req.valid.params as { id: string }).id, 'approved')),
);
/** Marking a settlement paid is money movement: password re-entry required. */
adminRoutes.post(
  '/settlements/:id/pay',
  requirePermission('settlements:manage'),
  requireRecentReauth,
  validate({ params: idParams, body: z.object({ paidReference: z.string().trim().min(3).max(60) }) }),
  async (req, res) =>
    sendData(
      res,
      await advanceSettlement(
        actor(req),
        (req.valid.params as { id: string }).id,
        'paid',
        (req.valid.body as { paidReference: string }).paidReference,
      ),
    ),
);

// ------------------------------------------------------------------ operator accounts
adminRoutes.get(
  '/users',
  requirePermission('users:manage'),
  validate({ query: z.object({ role: z.enum(ROLES).optional() }) }),
  async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, email, full_name AS name, role, mfa_enabled, disabled_at, locked_until, created_at FROM users WHERE ($1::text IS NULL OR role = $1) ORDER BY role, full_name LIMIT 500`,
      [(req.valid.query as { role?: string }).role ?? null],
    );
    sendData(res, rows);
  },
);

const operatorSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(2).max(120),
  phone: phone.optional(),
  role: z.enum(OPERATOR_ROLES as [string, ...string[]]),
  warehouseIds: z.array(uuid).max(20).default([]),
});

/** Creates an operator with MFA on and a one-time temporary password (shown once, never stored). Re-auth required. */
adminRoutes.post('/users', requirePermission('users:manage'), requireRecentReauth, validate({ body: operatorSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof operatorSchema>;
  const temporaryPassword = `Tmp-${randomToken(9)}9a`;
  const user = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO users (email, full_name, phone, password_hash, role, mfa_enabled) VALUES ($1, $2, $3, $4, $5, true) RETURNING id, email, full_name AS name, role`,
      [b.email, b.name, b.phone ?? null, await bcrypt.hash(temporaryPassword, 12), b.role],
    );
    for (const w of b.warehouseIds) await db.query('INSERT INTO warehouse_staff (warehouse_id, user_id) VALUES ($1, $2)', [w, rows[0].id]);
    await recordAudit(db, actor(req), {
      action: 'user.created',
      entityType: 'user',
      entityId: rows[0].id,
      after: { email: b.email, role: b.role },
    });
    return rows[0];
  });
  sendData(res, { ...user, temporaryPassword }, 201);
});

adminRoutes.patch(
  '/users/:id',
  requirePermission('users:manage'),
  requireRecentReauth,
  validate({ params: idParams, body: z.object({ disabled: z.boolean() }) }),
  async (req, res) => {
    const id = (req.valid.params as { id: string }).id;
    const { disabled } = req.valid.body as { disabled: boolean };
    if (id === req.auth!.userId) throw new AppError(422, 'CANNOT_CHANGE_SELF', 'You cannot disable your own account.');
    const out = await withTransaction(async (db) => {
      const { rows } = await db.query(
        `UPDATE users SET disabled_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1 RETURNING id, email, full_name AS name, role, disabled_at`,
        [id, disabled],
      );
      if (!rows[0]) throw notFound('User');
      await db.query(`UPDATE sessions SET revoked_at = now(), revoke_reason = 'access_changed' WHERE user_id = $1 AND revoked_at IS NULL`, [
        id,
      ]);
      await recordAudit(db, actor(req), { action: disabled ? 'user.disabled' : 'user.enabled', entityType: 'user', entityId: id });
      return rows[0];
    });
    sendData(res, out);
  },
);

// ------------------------------------------------------------------ audit trail
const auditQuery = pageQuerySchema.extend({
  action: z
    .string()
    .regex(/^[a-z_.]+$/)
    .max(60)
    .optional(),
  entityType: z
    .string()
    .regex(/^[a-z_]+$/)
    .max(40)
    .optional(),
  sellerId: uuid.optional(),
});

adminRoutes.get('/audit', requirePermission('audit:read'), validate({ query: auditQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof auditQuery>;
  const cursor = decodeCursor(q.cursor);
  const { rows } = await pool.query(
    `SELECT a.id, a.created_at, a.created_at::text AS cursor_ts, a.action, a.entity_type, a.entity_id, a.seller_id, a.actor_role, a.request_id, a.before, a.after,
            u.full_name AS actor_name
       FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
      WHERE ($1::text IS NULL OR a.action LIKE $1 || '%') AND ($2::text IS NULL OR a.entity_type = $2) AND ($3::uuid IS NULL OR a.seller_id = $3)
        AND ($4::timestamptz IS NULL OR (a.created_at, a.id) < ($4::timestamptz, $5::bigint))
      ORDER BY a.created_at DESC, a.id DESC LIMIT $6`,
    [q.action ?? null, q.entityType ?? null, q.sellerId ?? null, cursor?.createdAt ?? null, cursor ? Number(cursor.id) : null, q.limit + 1],
  );
  const page = paginate(rows, q.limit);
  sendPage(res, page.items, page.nextCursor);
});

// ------------------------------------------------------------------ webhooks & jobs
adminRoutes.get(
  '/webhooks',
  requirePermission('webhooks:read'),
  validate({
    query: z.object({ provider: z.enum(['sandpay', 'sandship']).optional(), outcome: z.enum(['applied', 'ignored', 'failed']).optional() }),
  }),
  async (req, res) => {
    const q = req.valid.query as { provider?: string; outcome?: string };
    const { rows } = await pool.query(
      `SELECT id, provider, event_id, event_type, received_at, processed_at, outcome, error, deliveries FROM webhook_events
        WHERE ($1::text IS NULL OR provider = $1) AND ($2::text IS NULL OR outcome = $2) ORDER BY id DESC LIMIT 200`,
      [q.provider ?? null, q.outcome ?? null],
    );
    sendData(res, rows);
  },
);

/** Re-applies a stored (failed) event after the cause was fixed. Handlers are idempotent. */
adminRoutes.post(
  '/webhooks/:id/reprocess',
  requirePermission('jobs:manage'),
  validate({ params: z.object({ id: z.coerce.number().int().positive() }) }),
  async (req, res) => {
    const { rows } = await pool.query('SELECT provider, payload, outcome FROM webhook_events WHERE id = $1', [
      (req.valid.params as { id: number }).id,
    ]);
    if (!rows[0]) throw notFound('Webhook event');
    if (rows[0].outcome !== 'failed') throw new AppError(409, 'NOT_FAILED', 'Only failed events can be reprocessed.');
    const result = await receiveEvent(rows[0].provider, rows[0].payload);
    await recordAudit(pool, actor(req), {
      action: 'webhook.reprocessed',
      entityType: 'webhook_event',
      entityId: String((req.valid.params as { id: number }).id),
      after: result,
    });
    sendData(res, result);
  },
);

adminRoutes.get('/jobs/failed', requirePermission('jobs:manage'), async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT id, queue, job_id, job_name, error, attempts, failed_at, retried_at FROM failed_jobs ORDER BY failed_at DESC LIMIT 100',
  );
  sendData(res, rows);
});

adminRoutes.post('/jobs/failed/:id/retry', requirePermission('jobs:manage'), validate({ params: idParams }), async (req, res) => {
  const id = (req.valid.params as { id: string }).id;
  const out = await retryFailedJob(id);
  if (!out) throw notFound('Failed job');
  await recordAudit(pool, actor(req), { action: 'job.retried', entityType: 'failed_job', entityId: id, after: out });
  sendData(res, out);
});

adminRoutes.get('/operations', requirePermission('jobs:manage'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM outbox_events WHERE dispatched_at IS NULL) AS outbox_backlog,
            (SELECT count(*)::int FROM reservations WHERE status = 'active') AS active_reservations,
            (SELECT count(*)::int FROM reservations WHERE status = 'active' AND expires_at < now()) AS overdue_reservations,
            (SELECT count(*)::int FROM orders WHERE status = 'pending_payment') AS pending_payment_orders,
            (SELECT count(*)::int FROM refunds WHERE status = 'pending') AS pending_refunds,
            (SELECT count(*)::int FROM webhook_events WHERE outcome = 'failed') AS failed_webhooks,
            (SELECT count(*)::int FROM failed_jobs WHERE retried_at IS NULL) AS failed_jobs,
            (SELECT count(*)::int FROM shipments WHERE status NOT IN ('delivered') AND updated_at < now() - interval '1 hour') AS stale_shipments,
            (SELECT count(*)::int FROM notifications WHERE status = 'queued' AND created_at < now() - make_interval(secs => $1)) AS delayed_emails,
            (SELECT count(*)::int FROM stock_levels WHERE reserved > on_hand) AS oversold_rows`,
    [env.NOTIFICATION_DELAY_ALERT_SECONDS],
  );
  sendData(res, rows[0]);
});

// ------------------------------------------------------------------ reports (one query each, no N+1)
const period = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

adminRoutes.get('/reports/summary', requirePermission('reports:read'), validate({ query: period }), async (req, res) => {
  const { days } = req.valid.query as { days: number };
  const [kpis, daily, topProducts, sellers, funnel] = await Promise.all([
    pool.query(
      `SELECT count(*) FILTER (WHERE status IN ('paid', 'completed'))::int AS paid_orders,
              coalesce(sum(total_cents) FILTER (WHERE status IN ('paid', 'completed')), 0)::bigint AS gmv_cents,
              coalesce(avg(total_cents) FILTER (WHERE status IN ('paid', 'completed')), 0)::int AS aov_cents,
              count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_orders,
              (SELECT coalesce(sum(commission_cents), 0)::bigint FROM seller_orders so JOIN orders o2 ON o2.id = so.order_id
                WHERE o2.status IN ('paid', 'completed') AND o2.paid_at > now() - make_interval(days => $1)) AS commission_cents,
              (SELECT coalesce(sum(amount_cents), 0)::bigint FROM refunds WHERE status = 'succeeded' AND completed_at > now() - make_interval(days => $1)) AS refunds_cents
         FROM orders WHERE created_at > now() - make_interval(days => $1)`,
      [days],
    ),
    pool.query(
      `SELECT d::date AS day, coalesce(sum(o.total_cents), 0)::bigint AS gmv_cents, count(o.id)::int AS orders
         FROM generate_series(current_date - ($1 - 1), current_date, interval '1 day') d
         LEFT JOIN orders o ON o.paid_at::date = d::date AND o.status IN ('paid', 'completed') GROUP BY d ORDER BY d`,
      [days],
    ),
    pool.query(
      `SELECT oi.product_title AS title, sum(oi.quantity)::int AS units, sum(oi.line_total_cents)::bigint AS revenue_cents
         FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.status IN ('paid', 'completed') AND o.paid_at > now() - make_interval(days => $1)
        GROUP BY oi.product_title ORDER BY revenue_cents DESC LIMIT 10`,
      [days],
    ),
    pool.query(
      `SELECT s.display_name AS seller, count(DISTINCT so.id)::int AS orders, coalesce(sum(so.subtotal_cents - so.discount_cents), 0)::bigint AS sales_cents,
              coalesce(sum(so.commission_cents), 0)::bigint AS commission_cents,
              (SELECT count(*)::int FROM returns r WHERE r.seller_id = s.id AND r.created_at > now() - make_interval(days => $1)) AS returns
         FROM sellers s LEFT JOIN seller_orders so ON so.seller_id = s.id AND so.status NOT IN ('awaiting_payment', 'cancelled') AND so.created_at > now() - make_interval(days => $1)
        WHERE s.status = 'approved' GROUP BY s.id ORDER BY sales_cents DESC`,
      [days],
    ),
    pool.query(
      `SELECT count(*) FILTER (WHERE kind = 'view')::int AS views, count(*) FILTER (WHERE kind = 'add_to_cart')::int AS add_to_cart,
              count(*) FILTER (WHERE kind = 'purchase')::int AS purchases,
              (SELECT count(*)::int FROM carts WHERE reminded_at IS NOT NULL AND created_at > now() - make_interval(days => $1)) AS abandoned_carts
         FROM product_events WHERE created_at > now() - make_interval(days => $1)`,
      [days],
    ),
  ]);
  sendData(res, {
    days,
    kpis: kpis.rows[0],
    daily: daily.rows,
    topProducts: topProducts.rows,
    sellers: sellers.rows,
    funnel: funnel.rows[0],
  });
});

adminRoutes.get('/reports/low-stock', requirePermission('reports:read'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT k.sku_code, p.title, s.display_name AS seller, w.code AS warehouse, sl.on_hand, sl.reserved, sl.on_hand - sl.reserved AS available
       FROM stock_levels sl JOIN skus k ON k.id = sl.sku_id JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = k.seller_id JOIN warehouses w ON w.id = sl.warehouse_id
      WHERE sl.on_hand - sl.reserved <= sl.low_stock_threshold AND p.status = 'active' ORDER BY available, k.sku_code LIMIT 200`,
  );
  sendData(res, rows);
});
