/** Seller portal: onboarding, dashboard, own orders, return decisions, settlements and review replies. */
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sellerOf } from '../../lib/ownership.js';
import { idParams, slug } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { decideReturn } from '../returns/service.js';
import { sellerCatalogRoutes } from './catalog.js';

export const sellerRoutes = Router();

export const onboardingSchema = z.object({
  legalName: z.string().trim().min(2).max(120),
  displayName: z.string().trim().min(2).max(60),
  slug,
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/, 'Enter a GSTIN in the standard 15-character format (synthetic).'),
  supportEmail: z.string().trim().toLowerCase().email(),
  payoutAccountLast4: z.string().regex(/^[0-9]{4}$/, 'Last 4 digits only.'),
});

/** Seller onboarding: creates (or resubmits) the application, which an administrator then reviews. */
sellerRoutes.post('/application', requirePermission('seller:apply'), validate({ body: onboardingSchema }), async (req, res) => {
  const a = actor(req);
  const b = req.valid.body as z.infer<typeof onboardingSchema>;
  const row = await withTransaction(async (db) => {
    const existing = await db.query('SELECT * FROM sellers WHERE owner_user_id = $1 FOR UPDATE', [a.actorId]);
    const s = existing.rows[0];
    if (s && !['rejected', 'pending'].includes(s.status))
      throw new AppError(409, 'ALREADY_ONBOARDED', `Your seller account is already ${s.status}.`);
    const { rows } = s
      ? await db.query(
          `UPDATE sellers SET legal_name = $2, display_name = $3, slug = $4, gstin = $5, support_email = $6, payout_account_last4 = $7, status = 'pending',
                  status_reason = NULL, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
          [s.id, b.legalName, b.displayName, b.slug, b.gstin, b.supportEmail, b.payoutAccountLast4],
        )
      : await db.query(
          `INSERT INTO sellers (owner_user_id, legal_name, display_name, slug, gstin, support_email, payout_account_last4) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [a.actorId, b.legalName, b.displayName, b.slug, b.gstin, b.supportEmail, b.payoutAccountLast4],
        );
    await recordAudit(db, a, {
      action: s ? 'seller.resubmitted' : 'seller.applied',
      entityType: 'seller',
      entityId: rows[0].id,
      sellerId: rows[0].id,
    });
    return rows[0];
  });
  sendData(res, row, 201);
});

sellerRoutes.get('/profile', requirePermission('seller:apply'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, legal_name, display_name, slug, gstin, support_email, payout_account_last4, status, status_reason, commission_rate_bps, approved_at, created_at
       FROM sellers WHERE owner_user_id = $1`,
    [req.auth!.userId],
  );
  sendData(res, rows[0] ?? null);
});

sellerRoutes.get('/dashboard', requirePermission('catalog:manage_own'), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const { rows } = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM seller_orders WHERE seller_id = $1 AND status IN ('to_fulfil', 'partially_shipped')) AS to_fulfil,
       (SELECT count(*)::int FROM returns WHERE seller_id = $1 AND status = 'requested') AS returns_to_decide,
       (SELECT count(*)::int FROM products WHERE seller_id = $1 AND status = 'active') AS active_products,
       (SELECT count(*)::int FROM stock_levels sl JOIN skus k ON k.id = sl.sku_id WHERE k.seller_id = $1 AND sl.on_hand - sl.reserved <= sl.low_stock_threshold) AS low_stock,
       (SELECT coalesce(sum(oi.line_total_cents), 0)::bigint FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE oi.seller_id = $1 AND o.status IN ('paid', 'completed') AND o.paid_at > now() - interval '30 days') AS sales_30d_cents,
       (SELECT coalesce(sum(net_cents), 0)::bigint FROM settlements WHERE seller_id = $1 AND status <> 'paid') AS unpaid_settlements_cents`,
    [sellerId],
  );
  sendData(res, rows[0]);
});

sellerRoutes.get(
  '/orders',
  requirePermission('seller_orders:manage_own'),
  validate({
    query: z.object({
      status: z.enum(['awaiting_payment', 'to_fulfil', 'partially_shipped', 'shipped', 'delivered', 'cancelled']).optional(),
    }),
  }),
  async (req, res) => {
    const { sellerId } = await sellerOf(pool, actor(req));
    const { rows } = await pool.query(
      `SELECT so.id, so.status, so.subtotal_cents::int, so.discount_cents::int, so.commission_cents::int, so.created_at, o.number AS order_number,
              (SELECT sum(quantity)::int FROM order_items WHERE seller_order_id = so.id) AS units,
              (SELECT sum(shipped_qty)::int FROM order_items WHERE seller_order_id = so.id) AS shipped_units
         FROM seller_orders so JOIN orders o ON o.id = so.order_id
        WHERE so.seller_id = $1 AND ($2::text IS NULL OR so.status = $2) ORDER BY so.created_at DESC LIMIT 200`,
      [sellerId, (req.valid.query as { status?: string }).status ?? null],
    );
    sendData(res, rows);
  },
);

/** A seller sees only their part of an order, and only the shipping city/PIN (not the customer's phone or full address). */
sellerRoutes.get('/orders/:id', requirePermission('seller_orders:manage_own'), validate({ params: idParams }), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const { rows } = await pool.query(
    `SELECT so.id, so.status, so.subtotal_cents::int, so.discount_cents::int, so.commission_cents::int, so.created_at, o.number AS order_number, o.paid_at,
            o.shipping_address->>'city' AS ship_city, o.shipping_address->>'pincode' AS ship_pincode
       FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1 AND so.seller_id = $2`,
    [(req.valid.params as { id: string }).id, sellerId],
  );
  if (!rows[0]) throw notFound('Order');
  const [items, shipments] = await Promise.all([
    pool.query(
      `SELECT oi.id, oi.sku_code, oi.product_title, oi.quantity, oi.unit_price_cents::int, oi.discount_cents::int, oi.line_total_cents::int, oi.commission_cents::int,
              oi.shipped_qty, oi.returned_qty, w.code AS warehouse_code FROM order_items oi JOIN warehouses w ON w.id = oi.warehouse_id WHERE oi.seller_order_id = $1`,
      [rows[0].id],
    ),
    pool.query(
      `SELECT id, status, tracking_number, created_at, delivered_at FROM shipments WHERE seller_order_id = $1 ORDER BY created_at`,
      [rows[0].id],
    ),
  ]);
  sendData(res, { ...rows[0], items: items.rows, shipments: shipments.rows });
});

sellerRoutes.get('/returns', requirePermission('returns:decide_own'), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const { rows } = await pool.query(
    `SELECT r.id, r.number, r.status, r.quantity, r.reason, r.details, r.decision_note, r.refund_cents::int, r.version, r.created_at, oi.sku_code, oi.product_title, o.number AS order_number
       FROM returns r JOIN order_items oi ON oi.id = r.order_item_id JOIN orders o ON o.id = r.order_id WHERE r.seller_id = $1 ORDER BY r.created_at DESC LIMIT 200`,
    [sellerId],
  );
  sendData(res, rows);
});

sellerRoutes.post(
  '/returns/:id/decision',
  requirePermission('returns:decide_own'),
  validate({ params: idParams, body: z.object({ approve: z.boolean(), note: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await sellerOf(pool, a);
    sendData(
      res,
      await decideReturn(
        a,
        sellerId,
        (req.valid.params as { id: string }).id,
        req.valid.body as { approve: boolean; note?: string },
        req.header('if-match'),
      ),
    );
  },
);

sellerRoutes.get('/settlements', requirePermission('settlements:read_own'), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const { rows } = await pool.query(
    `SELECT id, period_start, period_end, gross_cents::int, commission_cents::int, refunds_cents::int, net_cents::int, status, paid_reference, created_at
       FROM settlements WHERE seller_id = $1 ORDER BY period_start DESC`,
    [sellerId],
  );
  sendData(res, rows);
});

sellerRoutes.get('/settlements/:id', requirePermission('settlements:read_own'), validate({ params: idParams }), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const s = await pool.query('SELECT * FROM settlements WHERE id = $1 AND seller_id = $2', [
    (req.valid.params as { id: string }).id,
    sellerId,
  ]);
  if (!s.rows[0]) throw notFound('Settlement');
  const lines = await pool.query(
    `SELECT sl.kind, sl.amount_cents::int, sl.commission_cents::int, oi.sku_code, oi.product_title, o.number AS order_number
       FROM settlement_lines sl LEFT JOIN order_items oi ON oi.id = coalesce(sl.order_item_id, (SELECT order_item_id FROM refunds WHERE id = sl.refund_id))
       LEFT JOIN orders o ON o.id = oi.order_id WHERE sl.settlement_id = $1 ORDER BY sl.id`,
    [s.rows[0].id],
  );
  sendData(res, { ...s.rows[0], lines: lines.rows });
});

sellerRoutes.get('/reviews', requirePermission('reviews:reply_own'), async (req, res) => {
  const { sellerId } = await sellerOf(pool, actor(req));
  const { rows } = await pool.query(
    `SELECT r.id, r.rating, r.title, r.body, r.seller_reply, r.status, r.created_at, p.title AS product_title
       FROM reviews r JOIN products p ON p.id = r.product_id WHERE p.seller_id = $1 ORDER BY r.created_at DESC LIMIT 200`,
    [sellerId],
  );
  sendData(res, rows);
});

sellerRoutes.post(
  '/reviews/:id/reply',
  requirePermission('reviews:reply_own'),
  validate({ params: idParams, body: z.object({ reply: z.string().trim().min(2).max(1000) }) }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await sellerOf(pool, a);
    const { rows } = await pool.query(
      `UPDATE reviews r SET seller_reply = $3 FROM products p WHERE r.id = $1 AND p.id = r.product_id AND p.seller_id = $2 RETURNING r.id, r.seller_reply`,
      [(req.valid.params as { id: string }).id, sellerId, (req.valid.body as { reply: string }).reply],
    );
    if (!rows[0]) throw notFound('Review');
    sendData(res, rows[0]);
  },
);

sellerRoutes.use(sellerCatalogRoutes);
