/**
 * Returns: customer requests → seller approves/rejects → warehouse receives (optionally restocks) →
 * refund of the item's paid value is requested automatically (once per return).
 */
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { queueNotification } from '../../lib/notify.js';
import { assertWarehouseAccess } from '../../lib/ownership.js';
import { assertTransition, assertVersion, RETURN } from '../../lib/state.js';
import { applyMovement } from '../inventory/service.js';
import { requestRefund } from '../orders/refunds.js';

export const RETURN_REASONS = ['damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'other'] as const;

export async function requestReturn(
  actor: Actor,
  p: { orderItemId: string; quantity: number; reason: (typeof RETURN_REASONS)[number]; details?: string },
) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT oi.*, o.customer_id, o.status AS order_status,
              (SELECT max(sh.delivered_at) FROM shipment_items si JOIN shipments sh ON sh.id = si.shipment_id
                WHERE si.order_item_id = oi.id AND sh.status = 'delivered') AS delivered_at,
              (SELECT coalesce(sum(si.quantity), 0) FROM shipment_items si JOIN shipments sh ON sh.id = si.shipment_id
                WHERE si.order_item_id = oi.id AND sh.status = 'delivered')::int AS delivered_qty,
              (SELECT coalesce(sum(r.quantity), 0) FROM returns r WHERE r.order_item_id = oi.id AND r.status NOT IN ('rejected', 'closed'))::int AS open_qty
         FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = $1 FOR UPDATE OF oi`,
      [p.orderItemId],
    );
    const item = rows[0];
    if (!item || item.customer_id !== actor.actorId) throw notFound('Order item');
    if (!item.delivered_at) throw conflict('NOT_DELIVERED', 'Items can be returned after they are delivered.');
    const windowEnds = new Date(item.delivered_at).getTime() + env.RETURN_WINDOW_DAYS * 86_400_000;
    if (Date.now() > windowEnds)
      throw conflict('RETURN_WINDOW_CLOSED', `Returns are accepted within ${env.RETURN_WINDOW_DAYS} days of delivery.`);
    const returnable = item.delivered_qty - item.open_qty;
    if (p.quantity > returnable)
      throw conflict(
        'RETURN_QUANTITY_EXCEEDED',
        returnable > 0 ? `You can return at most ${returnable} unit(s).` : 'These items already have a return in progress.',
        {
          returnable: Math.max(returnable, 0),
        },
      );
    const { rows: created } = await db.query(
      `INSERT INTO returns (order_id, order_item_id, seller_id, customer_id, quantity, reason, details) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [item.order_id, item.id, item.seller_id, actor.actorId, p.quantity, p.reason, p.details ?? null],
    );
    await recordAudit(db, actor, {
      action: 'return.requested',
      entityType: 'return',
      entityId: created[0].id,
      sellerId: item.seller_id,
      after: p,
    });
    const seller = await db.query<{ owner_user_id: string }>('SELECT owner_user_id FROM sellers WHERE id = $1', [item.seller_id]);
    await queueNotification(db, {
      userId: seller.rows[0]!.owner_user_id,
      template: 'seller.return_requested',
      subject: `Return requested: ${created[0].number}`,
      body: `A customer asked to return ${p.quantity} x ${item.sku_code} (${p.reason.replace(/_/g, ' ')}). Please decide in your seller portal.`,
      dedupeKey: `return-requested:${created[0].id}`,
    });
    return created[0];
  });
}

export async function decideReturn(
  actor: Actor,
  sellerId: string,
  returnId: string,
  d: { approve: boolean; note?: string },
  ifMatch?: string,
) {
  return withTransaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM returns WHERE id = $1 AND seller_id = $2 FOR UPDATE', [returnId, sellerId]);
    const r = rows[0];
    if (!r) throw notFound('Return');
    assertVersion(ifMatch, r.version);
    const to = d.approve ? 'approved' : 'rejected';
    assertTransition(RETURN, 'return', r.status, to);
    if (!d.approve && !d.note)
      throw new AppError(400, 'VALIDATION_ERROR', 'Give the customer a reason for rejecting.', {
        fields: { note: ['Required when rejecting.'] },
      });
    const { rows: upd } = await db.query(
      `UPDATE returns SET status = $2, decision_note = $3, decided_by = $4, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
      [returnId, to, d.note ?? null, actor.actorId],
    );
    await recordAudit(db, actor, {
      action: `return.${to}`,
      entityType: 'return',
      entityId: returnId,
      sellerId,
      before: { status: r.status },
      after: { status: to, note: d.note },
    });
    await queueNotification(db, {
      userId: r.customer_id,
      template: `return.${to}`,
      subject: `Return ${r.number} ${to}`,
      body: d.approve
        ? `Your return ${r.number} was approved. Send the item back using the SandShip return label (sandbox); the refund follows when it arrives.`
        : `Your return ${r.number} was not accepted: ${d.note}. Contact support if you disagree.`,
      dedupeKey: `return-${to}:${returnId}`,
    });
    return upd[0];
  });
}

/** Warehouse receives the item back; restock if sellable; refund the item's paid value (pro rata). */
export async function receiveReturn(actor: Actor, returnId: string, p: { restock: boolean; note?: string }) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT r.*, oi.warehouse_id, oi.sku_id, oi.quantity AS item_qty, oi.line_total_cents FROM returns r JOIN order_items oi ON oi.id = r.order_item_id
        WHERE r.id = $1 FOR UPDATE OF r`,
      [returnId],
    );
    const r = rows[0];
    if (!r) throw notFound('Return');
    await assertWarehouseAccess(db, actor, r.warehouse_id);
    assertTransition(RETURN, 'return', r.status, 'received');
    await db.query('UPDATE order_items SET returned_qty = returned_qty + $2 WHERE id = $1', [r.order_item_id, r.quantity]);
    if (p.restock)
      await applyMovement(db, {
        skuId: r.sku_id,
        warehouseId: r.warehouse_id,
        kind: 'return_restock',
        onHandDelta: r.quantity,
        reservedDelta: 0,
        idempotencyKey: `return-restock:${r.id}`,
        reason: `return ${r.number}`,
        referenceType: 'return',
        referenceId: r.id,
        actorId: actor.actorId,
      });
    // Exact pro-rata share of what was paid for the line (discounts included); integer paise.
    const refundCents = Math.floor((Number(r.line_total_cents) * r.quantity) / r.item_qty);
    await db.query(
      `UPDATE returns SET status = 'received', restock = $2, refund_cents = $3, version = version + 1, updated_at = now() WHERE id = $1`,
      [r.id, p.restock, refundCents],
    );
    await recordAudit(db, actor, {
      action: 'return.received',
      entityType: 'return',
      entityId: r.id,
      sellerId: r.seller_id,
      after: { restock: p.restock, note: p.note },
    });
    const { refund } = await requestRefund(db, actor, {
      orderId: r.order_id,
      amountCents: refundCents,
      reason: `Return ${r.number}`,
      idempotencyKey: `return-${r.id}`,
      returnId: r.id,
      orderItemId: r.order_item_id,
      sellerId: r.seller_id,
    });
    return { returnId: r.id, refundId: refund.id, refundCents };
  });
}

export async function returnsForCustomer(customerId: string) {
  const { rows } = await pool.query(
    `SELECT r.id, r.number, r.status, r.quantity, r.reason, r.refund_cents::int, r.created_at, oi.product_title, oi.sku_code, o.number AS order_number, o.id AS order_id
       FROM returns r JOIN order_items oi ON oi.id = r.order_item_id JOIN orders o ON o.id = r.order_id WHERE r.customer_id = $1 ORDER BY r.created_at DESC LIMIT 100`,
    [customerId],
  );
  return rows;
}
