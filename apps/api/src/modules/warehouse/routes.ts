/** Warehouse operations: stock receiving/adjustments, the pick-pack queue, shipments and returned goods. */
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { assertWarehouseAccess, warehousesOf } from '../../lib/ownership.js';
import { idempotencyKey, idParams, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createShipment } from '../fulfilment/service.js';
import { adjustStock } from '../inventory/service.js';
import { receiveReturn } from '../returns/service.js';

export const warehouseRoutes = Router();

const scope = async (req: Parameters<typeof actor>[0], warehouseId?: string) => {
  const a = actor(req);
  if (warehouseId) {
    await assertWarehouseAccess(pool, a, warehouseId);
    return [warehouseId];
  }
  const mine = await warehousesOf(pool, a);
  return mine === 'all' ? null : mine;
};

warehouseRoutes.get('/warehouses', requirePermission('fulfilment:pick_pack'), async (req, res) => {
  const ids = await scope(req);
  const { rows } = await pool.query(
    `SELECT id, code, name, city, pincode, active FROM warehouses WHERE ($1::uuid[] IS NULL OR id = ANY($1)) ORDER BY code`,
    [ids],
  );
  sendData(res, rows);
});

const wq = z.object({ warehouseId: uuid.optional() });

/** Paid items waiting to be picked and packed, grouped per seller order. */
warehouseRoutes.get('/queue', requirePermission('fulfilment:pick_pack'), validate({ query: wq }), async (req, res) => {
  const ids = await scope(req, (req.valid.query as { warehouseId?: string }).warehouseId);
  const { rows } = await pool.query(
    `SELECT so.id AS seller_order_id, o.number AS order_number, o.paid_at, s.display_name AS seller_name, so.status,
            json_agg(json_build_object('orderItemId', oi.id, 'skuCode', oi.sku_code, 'title', oi.product_title, 'quantity', oi.quantity,
                     'shipped', oi.shipped_qty, 'remaining', oi.quantity - oi.shipped_qty, 'warehouseId', oi.warehouse_id, 'warehouseCode', w.code)
                     ORDER BY oi.sku_code) AS items
       FROM seller_orders so JOIN orders o ON o.id = so.order_id JOIN sellers s ON s.id = so.seller_id
       JOIN order_items oi ON oi.seller_order_id = so.id AND oi.shipped_qty < oi.quantity JOIN warehouses w ON w.id = oi.warehouse_id
      WHERE so.status IN ('to_fulfil', 'partially_shipped') AND ($1::uuid[] IS NULL OR oi.warehouse_id = ANY($1))
      GROUP BY so.id, o.number, o.paid_at, s.display_name ORDER BY o.paid_at LIMIT 200`,
    [ids],
  );
  sendData(res, rows);
});

const shipmentSchema = z.object({
  sellerOrderId: uuid,
  items: z
    .array(z.object({ orderItemId: uuid, quantity: z.coerce.number().int().min(1).max(10) }))
    .min(1)
    .max(50),
});

warehouseRoutes.post('/shipments', requirePermission('fulfilment:pick_pack'), validate({ body: shipmentSchema }), async (req, res) => {
  const key = idempotencyKey.safeParse(req.header('idempotency-key'));
  if (!key.success) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.');
  const result = await createShipment(actor(req), { ...(req.valid.body as z.infer<typeof shipmentSchema>), idempotencyKey: key.data });
  sendData(res, result, result.replayed ? 200 : 201);
});

warehouseRoutes.get(
  '/shipments',
  requirePermission('fulfilment:pick_pack'),
  validate({ query: wq.extend({ status: z.string().max(30).optional() }) }),
  async (req, res) => {
    const q = req.valid.query as { warehouseId?: string; status?: string };
    const ids = await scope(req, q.warehouseId);
    const { rows } = await pool.query(
      `SELECT sh.id, sh.status, sh.tracking_number, sh.created_at, sh.updated_at, sh.delivered_at, o.number AS order_number, w.code AS warehouse_code,
              (SELECT sum(quantity)::int FROM shipment_items WHERE shipment_id = sh.id) AS units
         FROM shipments sh JOIN orders o ON o.id = sh.order_id JOIN warehouses w ON w.id = sh.warehouse_id
        WHERE ($1::uuid[] IS NULL OR sh.warehouse_id = ANY($1)) AND ($2::text IS NULL OR sh.status = $2)
        ORDER BY sh.created_at DESC LIMIT 200`,
      [ids, q.status ?? null],
    );
    sendData(res, rows);
  },
);

warehouseRoutes.get(
  '/stock',
  requirePermission('inventory:adjust'),
  validate({ query: wq.extend({ q: z.string().trim().max(60).optional(), lowOnly: z.enum(['true', 'false']).optional() }) }),
  async (req, res) => {
    const q = req.valid.query as { warehouseId?: string; q?: string; lowOnly?: string };
    const ids = await scope(req, q.warehouseId);
    const { rows } = await pool.query(
      `SELECT k.id AS sku_id, k.sku_code, p.title, s.display_name AS seller_name, w.id AS warehouse_id, w.code AS warehouse_code,
              coalesce(sl.on_hand, 0) AS on_hand, coalesce(sl.reserved, 0) AS reserved, coalesce(sl.on_hand - sl.reserved, 0) AS available,
              coalesce(sl.low_stock_threshold, 3) AS low_stock_threshold
         FROM stock_levels sl JOIN skus k ON k.id = sl.sku_id JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = k.seller_id
         JOIN warehouses w ON w.id = sl.warehouse_id
        WHERE ($1::uuid[] IS NULL OR sl.warehouse_id = ANY($1)) AND ($2::text IS NULL OR k.sku_code ILIKE $2 || '%' OR p.title ILIKE '%' || $2 || '%')
          AND ($3::boolean IS NOT TRUE OR sl.on_hand - sl.reserved <= sl.low_stock_threshold)
        ORDER BY w.code, k.sku_code LIMIT 500`,
      [ids, q.q ?? null, q.lowOnly === 'true'],
    );
    sendData(res, rows);
  },
);

/** Find a SKU by code or title, so goods can be received for a product that has no stock row yet. */
warehouseRoutes.get(
  '/skus',
  requirePermission('inventory:adjust'),
  validate({ query: z.object({ q: z.string().trim().min(2).max(60) }) }),
  async (req, res) => {
    const q = (req.valid.query as { q: string }).q;
    const { rows } = await pool.query(
      `SELECT k.id, k.sku_code, p.title, s.display_name AS seller_name FROM skus k JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = k.seller_id
        WHERE k.active AND (k.sku_code ILIKE $1 || '%' OR p.title ILIKE '%' || $1 || '%') ORDER BY k.sku_code LIMIT 20`,
      [q],
    );
    sendData(res, rows);
  },
);

const adjustSchema = z.object({
  skuId: uuid,
  warehouseId: uuid,
  kind: z.enum(['receive', 'adjust', 'damage']),
  quantity: z.coerce
    .number()
    .int()
    .min(-10_000)
    .max(10_000)
    .refine((v) => v !== 0, 'Quantity cannot be zero.'),
  reason: z.string().trim().min(3, 'Give a reason.').max(200),
});

/** Receive goods / correct a count / write off damage. Idempotent per Idempotency-Key (e.g. the delivery note number). */
warehouseRoutes.post('/stock/movements', requirePermission('inventory:adjust'), validate({ body: adjustSchema }), async (req, res) => {
  const key = idempotencyKey.safeParse(req.header('idempotency-key'));
  if (!key.success) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (e.g. the delivery note number).');
  const b = req.valid.body as z.infer<typeof adjustSchema>;
  const a = actor(req);
  const result = await withTransaction(async (db) => {
    await assertWarehouseAccess(db, a, b.warehouseId);
    const sku = await db.query<{ seller_id: string }>('SELECT seller_id FROM skus WHERE id = $1', [b.skuId]);
    if (!sku.rows[0]) throw notFound('SKU');
    return adjustStock(db, a, { ...b, idempotencyKey: key.data, sellerId: sku.rows[0].seller_id });
  });
  sendData(res, result, result.applied ? 201 : 200);
});

warehouseRoutes.get('/returns', requirePermission('returns:receive'), validate({ query: wq }), async (req, res) => {
  const ids = await scope(req, (req.valid.query as { warehouseId?: string }).warehouseId);
  const { rows } = await pool.query(
    `SELECT r.id, r.number, r.status, r.quantity, r.reason, r.details, oi.sku_code, oi.product_title, w.code AS warehouse_code, o.number AS order_number
       FROM returns r JOIN order_items oi ON oi.id = r.order_item_id JOIN warehouses w ON w.id = oi.warehouse_id JOIN orders o ON o.id = r.order_id
      WHERE r.status = 'approved' AND ($1::uuid[] IS NULL OR oi.warehouse_id = ANY($1)) ORDER BY r.updated_at LIMIT 200`,
    [ids],
  );
  sendData(res, rows);
});

warehouseRoutes.post(
  '/returns/:id/receive',
  requirePermission('returns:receive'),
  validate({ params: idParams, body: z.object({ restock: z.boolean(), note: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    sendData(
      res,
      await receiveReturn(actor(req), (req.valid.params as { id: string }).id, req.valid.body as { restock: boolean; note?: string }),
    );
  },
);
