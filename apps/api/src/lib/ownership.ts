/**
 * Resource-level authorization. Roles (lib/permissions.ts) say what kind of action is allowed; these
 * helpers say WHICH records: a seller only ever touches their own catalog, stock, orders and money; a
 * warehouse operator only the warehouses they are assigned to; a customer only their own orders.
 *
 * Records that exist but belong to someone else are reported as 404, not 403, so ids cannot be probed.
 */
import type { Db } from '../db/pool.js';
import type { Actor } from './context.js';
import { AppError, forbidden, notFound } from './errors.js';

export interface SellerContext {
  sellerId: string;
  status: 'pending' | 'approved' | 'suspended' | 'rejected';
}

/** The seller account owned by this user. `requireApproved` blocks selling until onboarding is approved. */
export async function sellerOf(db: Db, actor: Actor, requireApproved = true): Promise<SellerContext> {
  if (actor.role !== 'seller') throw forbidden();
  const { rows } = await db.query<{ id: string; status: SellerContext['status'] }>(
    'SELECT id, status FROM sellers WHERE owner_user_id = $1',
    [actor.actorId],
  );
  const s = rows[0];
  if (!s) throw new AppError(403, 'SELLER_NOT_ONBOARDED', 'Complete seller onboarding first.');
  if (requireApproved && s.status !== 'approved')
    throw new AppError(403, 'SELLER_NOT_APPROVED', `Your seller account is ${s.status}. Selling is available once it is approved.`);
  return { sellerId: s.id, status: s.status };
}

/** Loads a product only if it belongs to the seller (else 404). Locks it when `forUpdate`. */
export async function ownedProduct(db: Db, sellerId: string, productId: string, forUpdate = false) {
  const { rows } = await db.query(`SELECT * FROM products WHERE id = $1 AND seller_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`, [
    productId,
    sellerId,
  ]);
  if (!rows[0]) throw notFound('Product');
  return rows[0] as { id: string; seller_id: string; status: string; version: number; title: string; category_id: string };
}

export async function ownedSku(db: Db, sellerId: string, skuId: string, forUpdate = false) {
  const { rows } = await db.query(`SELECT * FROM skus WHERE id = $1 AND seller_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`, [
    skuId,
    sellerId,
  ]);
  if (!rows[0]) throw notFound('SKU');
  return rows[0] as { id: string; product_id: string; price_cents: number; version: number; sku_code: string; active: boolean };
}

/** Warehouse operators act only in their assigned warehouses; administrators may act anywhere. */
export async function assertWarehouseAccess(db: Db, actor: Actor, warehouseId: string) {
  if (actor.role === 'marketplace_admin') return;
  if (actor.role !== 'warehouse_operator') throw forbidden();
  const { rowCount } = await db.query('SELECT 1 FROM warehouse_staff WHERE warehouse_id = $1 AND user_id = $2', [
    warehouseId,
    actor.actorId,
  ]);
  if (!rowCount) throw notFound('Warehouse');
}

export async function warehousesOf(db: Db, actor: Actor): Promise<string[] | 'all'> {
  if (actor.role === 'marketplace_admin') return 'all';
  const { rows } = await db.query<{ warehouse_id: string }>('SELECT warehouse_id FROM warehouse_staff WHERE user_id = $1', [actor.actorId]);
  return rows.map((r) => r.warehouse_id);
}

/** A customer's own order, or any order for support/admin. Everyone else: 404. */
export async function visibleOrder(db: Db, actor: Actor, orderId: string, forUpdate = false) {
  const { rows } = await db.query(`SELECT * FROM orders WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [orderId]);
  const o = rows[0];
  if (!o) throw notFound('Order');
  const mayRead =
    actor.role === 'support_agent' || actor.role === 'marketplace_admin' || (actor.role === 'customer' && o.customer_id === actor.actorId);
  if (!mayRead) throw notFound('Order');
  return o as {
    id: string;
    number: string;
    customer_id: string;
    status: string;
    total_cents: number;
    version: number;
    payment_expires_at: Date;
    shipping_address: Record<string, string>;
  };
}
