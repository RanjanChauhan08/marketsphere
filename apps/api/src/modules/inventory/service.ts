/**
 * Inventory reservation engine.
 *
 * Every stock change is one row in stock_movements (the ledger) plus the matching change to
 * stock_levels, in the same transaction. The ledger's unique idempotency_key makes each movement
 * happen at most once: if the same movement is applied again (job retry, duplicate webhook, double
 * click) the INSERT conflicts and stock_levels is left alone.
 *
 * Overselling is prevented in two layers:
 *  1. reserve() uses a conditional UPDATE ... WHERE on_hand - reserved >= qty. PostgreSQL row locking
 *     serialises concurrent updates of the same row, and the second transaction re-evaluates the WHERE
 *     against the committed value, so when two customers race for the last unit exactly one UPDATE
 *     matches; the other gets 0 rows and OUT_OF_STOCK.
 *  2. The CHECK (reserved <= on_hand) constraint rejects any code path that would still oversell.
 */
import type { Db } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError } from '../../lib/errors.js';
import { reservationOutcomes } from '../../lib/metrics.js';
import { afterCommit } from '../../db/tx.js';
import { bumpCatalogVersion } from '../catalog/cache.js';

export type MovementKind = 'receive' | 'adjust' | 'reserve' | 'release' | 'commit' | 'return_restock' | 'damage';

interface Movement {
  skuId: string;
  warehouseId: string;
  kind: MovementKind;
  onHandDelta: number;
  reservedDelta: number;
  idempotencyKey: string;
  reason?: string;
  referenceType?: string;
  referenceId?: string;
  actorId?: string | null;
}

/**
 * Records a movement once. Returns false (and changes nothing) when a movement with this key already
 * exists. The stock_levels update runs only after the ledger insert succeeded.
 */
export async function applyMovement(db: Db, m: Movement): Promise<boolean> {
  const inserted = await db.query(
    `INSERT INTO stock_movements (sku_id, warehouse_id, kind, on_hand_delta, reserved_delta, reason, reference_type, reference_id, idempotency_key, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [
      m.skuId,
      m.warehouseId,
      m.kind,
      m.onHandDelta,
      m.reservedDelta,
      m.reason ?? null,
      m.referenceType ?? null,
      m.referenceId ?? null,
      m.idempotencyKey,
      m.actorId ?? null,
    ],
  );
  if (!inserted.rowCount) return false;
  await upsertLevel(db, m.skuId, m.warehouseId, m.onHandDelta, m.reservedDelta);
  // Invalidate cached search only once the change is visible to other connections.
  afterCommit(db, bumpCatalogVersion);
  return true;
}

/**
 * Adds deltas to a stock level. UPDATE first: PostgreSQL checks CHECK constraints on a proposed INSERT row
 * before ON CONFLICT is considered, so a negative delta must never go through the INSERT path.
 */
async function upsertLevel(db: Db, skuId: string, warehouseId: string, onHand: number, reserved: number) {
  const upd = await db.query(
    'UPDATE stock_levels SET on_hand = on_hand + $3, reserved = reserved + $4, updated_at = now() WHERE sku_id = $1 AND warehouse_id = $2',
    [skuId, warehouseId, onHand, reserved],
  );
  if (upd.rowCount) return;
  await db.query(
    `INSERT INTO stock_levels (sku_id, warehouse_id, on_hand, reserved) VALUES ($1, $2, $3, $4)
     ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET on_hand = stock_levels.on_hand + EXCLUDED.on_hand, reserved = stock_levels.reserved + EXCLUDED.reserved, updated_at = now()`,
    [skuId, warehouseId, onHand, reserved],
  );
}

/**
 * Holds `qty` units of a SKU for an order item, choosing the warehouse with the most available stock.
 * Throws OUT_OF_STOCK when no single warehouse can hold the full quantity.
 */
export async function reserve(db: Db, p: { skuId: string; qty: number; orderId: string; orderItemKey: string }) {
  const { rows: candidates } = await db.query<{ warehouse_id: string }>(
    `SELECT sl.warehouse_id FROM stock_levels sl JOIN warehouses w ON w.id = sl.warehouse_id
      WHERE sl.sku_id = $1 AND w.active AND sl.on_hand - sl.reserved >= $2 ORDER BY sl.on_hand - sl.reserved DESC, w.code`,
    [p.skuId, p.qty],
  );
  for (const c of candidates) {
    // The decisive, race-safe step: only succeeds if the stock is still there when the row lock is held.
    const res = await db.query(
      `UPDATE stock_levels SET reserved = reserved + $3, updated_at = now()
        WHERE sku_id = $1 AND warehouse_id = $2 AND on_hand - reserved >= $3`,
      [p.skuId, c.warehouse_id, p.qty],
    );
    if (res.rowCount) {
      await db.query(
        `INSERT INTO stock_movements (sku_id, warehouse_id, kind, on_hand_delta, reserved_delta, reference_type, reference_id, idempotency_key)
         VALUES ($1, $2, 'reserve', 0, $3, 'order', $4, $5)`,
        [p.skuId, c.warehouse_id, p.qty, p.orderId, `reserve:${p.orderItemKey}`],
      );
      reservationOutcomes.inc({ outcome: 'reserved' });
      afterCommit(db, bumpCatalogVersion);
      return { warehouseId: c.warehouse_id };
    }
  }
  reservationOutcomes.inc({ outcome: 'insufficient' });
  throw new AppError(409, 'OUT_OF_STOCK', 'Sorry, there is not enough stock for one of the items in your cart.', { skuId: p.skuId });
}

/** Releases an active reservation (order expired or cancelled). Idempotent. */
export async function releaseReservation(db: Db, reservationId: string, why: 'released' | 'expired') {
  const { rows } = await db.query<{ id: string; sku_id: string; warehouse_id: string; quantity: number; order_id: string }>(
    `UPDATE reservations SET status = $2, closed_at = now() WHERE id = $1 AND status = 'active'
     RETURNING id, sku_id, warehouse_id, quantity, order_id`,
    [reservationId, why],
  );
  const r = rows[0];
  if (!r) return false; // already committed/released: nothing to do
  await applyMovement(db, {
    skuId: r.sku_id,
    warehouseId: r.warehouse_id,
    kind: 'release',
    onHandDelta: 0,
    reservedDelta: -r.quantity,
    idempotencyKey: `release:${r.id}`,
    reason: why,
    referenceType: 'order',
    referenceId: r.order_id,
  });
  reservationOutcomes.inc({ outcome: why });
  return true;
}

/** Turns a reservation into a sale when the order is paid: stock leaves on_hand. Idempotent. */
export async function commitReservation(db: Db, reservationId: string) {
  const { rows } = await db.query<{ id: string; sku_id: string; warehouse_id: string; quantity: number; order_id: string }>(
    `UPDATE reservations SET status = 'committed', closed_at = now() WHERE id = $1 AND status = 'active'
     RETURNING id, sku_id, warehouse_id, quantity, order_id`,
    [reservationId],
  );
  const r = rows[0];
  if (!r) return false;
  await applyMovement(db, {
    skuId: r.sku_id,
    warehouseId: r.warehouse_id,
    kind: 'commit',
    onHandDelta: -r.quantity,
    reservedDelta: -r.quantity,
    idempotencyKey: `commit:${r.id}`,
    referenceType: 'order',
    referenceId: r.order_id,
  });
  reservationOutcomes.inc({ outcome: 'committed' });
  return true;
}

/** Goods received or counted in a warehouse. `idempotencyKey` comes from the client (e.g. the delivery note). */
export async function adjustStock(
  db: Db,
  actor: Actor,
  p: {
    skuId: string;
    warehouseId: string;
    kind: 'receive' | 'adjust' | 'damage';
    quantity: number;
    reason: string;
    idempotencyKey: string;
    sellerId: string;
  },
) {
  if (p.kind !== 'adjust' && p.quantity <= 0)
    throw new AppError(400, 'VALIDATION_ERROR', 'Quantity must be positive.', { fields: { quantity: ['Must be positive.'] } });
  const onHandDelta = p.kind === 'damage' ? -p.quantity : p.quantity;
  // Lock the row so the "cannot go below reserved" check and the update see the same numbers.
  const { rows } = await db.query<{ on_hand: number; reserved: number }>(
    'SELECT on_hand, reserved FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2 FOR UPDATE',
    [p.skuId, p.warehouseId],
  );
  const current = rows[0] ?? { on_hand: 0, reserved: 0 };
  if (current.on_hand + onHandDelta < current.reserved)
    throw new AppError(
      409,
      'BELOW_RESERVED',
      `Only ${current.on_hand - current.reserved} unit(s) are free; the rest are reserved for paid or pending orders.`,
      {
        onHand: current.on_hand,
        reserved: current.reserved,
      },
    );
  const applied = await applyMovement(db, {
    skuId: p.skuId,
    warehouseId: p.warehouseId,
    kind: p.kind,
    onHandDelta,
    reservedDelta: 0,
    idempotencyKey: `${p.kind}:${p.idempotencyKey}`,
    reason: p.reason,
    referenceType: 'manual',
    actorId: actor.actorId,
  });
  if (applied)
    await recordAudit(db, actor, {
      action: `stock.${p.kind}`,
      entityType: 'sku',
      entityId: p.skuId,
      sellerId: p.sellerId,
      before: current,
      after: { onHandDelta, warehouseId: p.warehouseId, reason: p.reason },
    });
  const after = await db.query(
    'SELECT on_hand, reserved, on_hand - reserved AS available FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
    [p.skuId, p.warehouseId],
  );
  return { applied, replayed: !applied, ...after.rows[0] };
}
