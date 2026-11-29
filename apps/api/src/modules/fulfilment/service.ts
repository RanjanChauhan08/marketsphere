/**
 * Fulfilment: warehouse pick/pack creates shipments (partial shipments allowed), SandShip issues the
 * label and tracking number, and tracking callbacks move shipments forward.
 *
 *  - Creating a shipment updates order_items.shipped_qty under row locks, so the same units can never
 *    be shipped twice (CHECK shipped_qty <= quantity is the backstop).
 *  - The label is requested by a job with the shipment id as Idempotency-Key: a retry returns the same
 *    label instead of buying a second one.
 *  - Tracking callbacks carry a per-shipment sequence number. Only newer events are applied, so a late
 *    or duplicated callback cannot move a delivered parcel back to "in transit".
 *  - If callbacks are lost (INC-5), reconcileShipments() polls the provider and applies what was missed.
 */
import type { Db } from '../../db/pool.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { queueNotification } from '../../lib/notify.js';
import { emit } from '../../lib/outbox.js';
import { assertWarehouseAccess } from '../../lib/ownership.js';
import { sandship } from '../../lib/providers.js';
import { canTransition, SHIPMENT } from '../../lib/state.js';

export interface ShipmentInput {
  sellerOrderId: string;
  items: { orderItemId: string; quantity: number }[];
  idempotencyKey: string;
}

export async function createShipment(actor: Actor, input: ShipmentInput) {
  const replay = await pool.query('SELECT id FROM shipments WHERE idempotency_key = $1', [input.idempotencyKey]);
  if (replay.rows[0]) return { shipmentId: replay.rows[0].id as string, replayed: true };

  const id = await withTransaction(async (db) => {
    const so = await db.query('SELECT * FROM seller_orders WHERE id = $1 FOR UPDATE', [input.sellerOrderId]);
    const sellerOrder = so.rows[0];
    if (!sellerOrder) throw notFound('Seller order');
    if (!['to_fulfil', 'partially_shipped'].includes(sellerOrder.status))
      throw conflict('NOT_READY_TO_SHIP', `This order is ${sellerOrder.status.replace(/_/g, ' ')} and cannot be shipped.`);
    const ids = input.items.map((i) => i.orderItemId);
    if (new Set(ids).size !== ids.length) throw new AppError(400, 'VALIDATION_ERROR', 'Each item may appear once.');
    const { rows: items } = await db.query(`SELECT * FROM order_items WHERE id = ANY($1) AND seller_order_id = $2 ORDER BY id FOR UPDATE`, [
      ids,
      sellerOrder.id,
    ]);
    if (items.length !== ids.length) throw notFound('Order item');
    const warehouses = new Set(items.map((i) => i.warehouse_id as string));
    if (warehouses.size !== 1) throw new AppError(422, 'MIXED_WAREHOUSES', 'A shipment can only contain items from one warehouse.');
    const warehouseId = [...warehouses][0]!;
    await assertWarehouseAccess(db, actor, warehouseId);
    for (const it of input.items) {
      const row = items.find((i) => i.id === it.orderItemId)!;
      const remaining = row.quantity - row.shipped_qty;
      if (it.quantity > remaining)
        throw conflict('OVER_SHIPMENT', `Only ${remaining} unit(s) of ${row.sku_code} are left to ship.`, {
          orderItemId: row.id,
          remaining,
        });
    }
    const sh = await db.query<{ id: string }>(
      `INSERT INTO shipments (seller_order_id, order_id, warehouse_id, idempotency_key, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [sellerOrder.id, sellerOrder.order_id, warehouseId, input.idempotencyKey, actor.actorId],
    );
    const shipmentId = sh.rows[0]!.id;
    for (const it of input.items) {
      await db.query('INSERT INTO shipment_items (shipment_id, order_item_id, quantity) VALUES ($1, $2, $3)', [
        shipmentId,
        it.orderItemId,
        it.quantity,
      ]);
      await db.query('UPDATE order_items SET shipped_qty = shipped_qty + $2 WHERE id = $1', [it.orderItemId, it.quantity]);
    }
    const left = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM order_items WHERE seller_order_id = $1 AND shipped_qty < quantity`,
      [sellerOrder.id],
    );
    const next = left.rows[0]!.n === 0 ? 'shipped' : 'partially_shipped';
    await db.query(`UPDATE seller_orders SET status = $2, version = version + 1, updated_at = now() WHERE id = $1`, [sellerOrder.id, next]);
    await recordAudit(db, actor, {
      action: 'shipment.created',
      entityType: 'shipment',
      entityId: shipmentId,
      sellerId: sellerOrder.seller_id,
      after: input.items,
    });
    await emit(db, 'shipment.requested', { shipmentId });
    return shipmentId;
  });
  return { shipmentId: id, replayed: false };
}

/** Job: buy the label from SandShip (idempotent by shipment id). */
export async function requestLabel(shipmentId: string) {
  const { rows } = await pool.query(
    `SELECT sh.id, sh.status, sh.provider_shipment_id, w.pincode AS from_pincode, o.shipping_address,
            (SELECT coalesce(sum(k.weight_grams * si.quantity), 500) FROM shipment_items si JOIN order_items oi ON oi.id = si.order_item_id
               JOIN skus k ON k.id = oi.sku_id WHERE si.shipment_id = sh.id)::int AS weight
       FROM shipments sh JOIN warehouses w ON w.id = sh.warehouse_id JOIN orders o ON o.id = sh.order_id WHERE sh.id = $1`,
    [shipmentId],
  );
  const s = rows[0];
  if (!s || s.provider_shipment_id) return { skipped: true };
  const addr = s.shipping_address as Record<string, string>;
  const p = await sandship.createShipment(
    {
      shipmentId: s.id,
      fromPincode: s.from_pincode,
      to: { name: addr.name!, city: addr.city!, pincode: addr.pincode! },
      weightGrams: s.weight,
    },
    `shipment-${s.id}`,
  );
  await pool.query(
    `UPDATE shipments SET provider_shipment_id = $2, tracking_number = $3, status = CASE WHEN status = 'label_pending' THEN 'label_created' ELSE status END,
            updated_at = now() WHERE id = $1 AND provider_shipment_id IS NULL`,
    [s.id, p.id, p.trackingNumber],
  );
  return { trackingNumber: p.trackingNumber };
}

/** Applies one tracking event if it is newer than what we have. Idempotent and order-safe. */
export async function applyShipmentUpdate(e: {
  providerId: string;
  seq: number;
  status: string;
  description: string | null;
  occurredAt: string;
}) {
  return withTransaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM shipments WHERE provider_shipment_id = $1 FOR UPDATE', [e.providerId]);
    const sh = rows[0];
    if (!sh) return { outcome: 'ignored' as const, detail: 'unknown shipment' };
    await db.query(
      `INSERT INTO shipment_events (shipment_id, seq, status, description, occurred_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (shipment_id, seq) DO NOTHING`,
      [sh.id, e.seq, e.status, e.description, e.occurredAt],
    );
    if (e.seq <= sh.last_event_seq) return { outcome: 'ignored' as const, detail: `stale event (seq ${e.seq} <= ${sh.last_event_seq})` };
    if (e.status !== sh.status && !canTransition(SHIPMENT, sh.status, e.status))
      return { outcome: 'ignored' as const, detail: `transition ${sh.status} -> ${e.status} not allowed` };
    await db.query(
      `UPDATE shipments SET status = $2, last_event_seq = $3, updated_at = now(), delivered_at = CASE WHEN $2 = 'delivered' THEN $4::timestamptz ELSE delivered_at END WHERE id = $1`,
      [sh.id, e.status, e.seq, e.occurredAt],
    );
    if (e.status === 'delivered') await afterDelivery(db, sh);
    else if (e.status === 'in_transit' && sh.status === 'label_created') await notifyShipped(db, sh);
    return { outcome: 'applied' as const, detail: `shipment ${e.status}` };
  });
}

async function notifyShipped(db: Db, sh: { id: string; order_id: string }) {
  const o = await db.query<{ customer_id: string; number: string; tracking_number: string }>(
    `SELECT o.customer_id, o.number, s.tracking_number FROM orders o JOIN shipments s ON s.order_id = o.id WHERE s.id = $1`,
    [sh.id],
  );
  const r = o.rows[0]!;
  await queueNotification(db, {
    userId: r.customer_id,
    template: 'shipment.shipped',
    subject: `Part of order ${r.number} has shipped`,
    body: `Tracking number ${r.tracking_number} (SandShip sandbox). Follow it on your order page.`,
    dedupeKey: `shipment-shipped:${sh.id}`,
  });
}

/** Delivered: close the seller order when everything has arrived, and the order when all sellers are done. */
async function afterDelivery(db: Db, sh: { id: string; seller_order_id: string; order_id: string }) {
  await db.query(
    `UPDATE seller_orders so SET status = 'delivered', version = version + 1, updated_at = now()
      WHERE so.id = $1 AND so.status = 'shipped'
        AND NOT EXISTS (SELECT 1 FROM shipments x WHERE x.seller_order_id = so.id AND x.status <> 'delivered')`,
    [sh.seller_order_id],
  );
  await db.query(
    `UPDATE orders o SET status = 'completed', version = version + 1, updated_at = now()
      WHERE o.id = $1 AND o.status = 'paid'
        AND NOT EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status NOT IN ('delivered', 'cancelled'))`,
    [sh.order_id],
  );
  const o = await db.query<{ customer_id: string; number: string }>('SELECT customer_id, number FROM orders WHERE id = $1', [sh.order_id]);
  await queueNotification(db, {
    userId: o.rows[0]!.customer_id,
    template: 'shipment.delivered',
    subject: `Delivered: part of order ${o.rows[0]!.number}`,
    body: 'Your parcel was delivered. You can now review the items or request a return from your order page.',
    dedupeKey: `shipment-delivered:${sh.id}`,
  });
}

/** Polls SandShip for shipments whose callbacks may have been lost, and applies missed events in order. */
export async function reconcileShipments(staleMinutes = 30) {
  const { rows } = await pool.query<{ provider_shipment_id: string }>(
    `SELECT provider_shipment_id FROM shipments WHERE provider_shipment_id IS NOT NULL AND status NOT IN ('delivered')
        AND updated_at < now() - make_interval(mins => $1) ORDER BY updated_at LIMIT 100`,
    [staleMinutes],
  );
  let applied = 0;
  for (const r of rows) {
    try {
      const p = await sandship.getShipment(r.provider_shipment_id);
      for (const ev of (p.events ?? []).sort((a, b) => a.seq - b.seq)) {
        const res = await applyShipmentUpdate({
          providerId: p.id,
          seq: ev.seq,
          status: ev.status,
          description: ev.description,
          occurredAt: ev.occurredAt,
        });
        if (res.outcome === 'applied') applied++;
      }
      await pool.query('UPDATE shipments SET updated_at = now() WHERE provider_shipment_id = $1', [r.provider_shipment_id]);
    } catch (err) {
      logger.warn({ shipment: r.provider_shipment_id, err: (err as Error).message }, 'shipment reconciliation failed');
    }
  }
  return { checked: rows.length, applied };
}
