/**
 * Shopping cart. Adding to the cart does NOT reserve stock (that happens at checkout, for a limited
 * time), so abandoned carts never hold inventory hostage. Quantities are checked against live stock so
 * customers get early feedback, but the binding check is the reservation at checkout.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { findDiscount, loadCartLines, quoteLines } from './pricing.js';

export async function activeCartId(db: Db, customerId: string, create = true): Promise<string | null> {
  const found = await db.query<{ id: string }>(`SELECT id FROM carts WHERE customer_id = $1 AND status = 'active'`, [customerId]);
  if (found.rows[0]) return found.rows[0].id;
  // An abandoned cart comes back when the customer returns, items intact.
  // (A concurrent revive/create can make this hit the one-active-cart index: the request then fails
  // cleanly with 409 ALREADY_EXISTS and the client retries.)
  const back = await db.query<{ id: string }>(
    `UPDATE carts SET status = 'active', updated_at = now()
      WHERE id = (SELECT id FROM carts WHERE customer_id = $1 AND status = 'abandoned' ORDER BY updated_at DESC LIMIT 1)
      RETURNING id`,
    [customerId],
  );
  if (back.rows[0]) return back.rows[0].id;
  if (!create) return null;
  // The partial unique index makes concurrent "create cart" requests converge on one cart.
  const created = await db.query<{ id: string }>(
    `INSERT INTO carts (customer_id) VALUES ($1) ON CONFLICT (customer_id) WHERE status = 'active' DO NOTHING RETURNING id`,
    [customerId],
  );
  if (created.rows[0]) return created.rows[0].id;
  return (await db.query<{ id: string }>(`SELECT id FROM carts WHERE customer_id = $1 AND status = 'active'`, [customerId])).rows[0]!.id;
}

/** Cart view with a live quote. If the pricing engine is down the cart still shows, without discounts. */
export async function cartView(customerId: string, discountCode?: string) {
  const cartId = await activeCartId(pool, customerId, false);
  if (!cartId) return { id: null, items: [], quote: null, warnings: [] as string[] };
  const lines = await loadCartLines(pool, cartId);
  const warnings: string[] = [];
  for (const l of lines) {
    if (!l.purchasable) warnings.push(`${l.product_title} (${l.sku_code}) is no longer available.`);
    else if (l.available < l.quantity) warnings.push(`Only ${l.available} left of ${l.product_title} (${l.sku_code}).`);
  }
  let quote = null;
  let discountError: { code: string; message: string } | null = null;
  const buyable = lines.filter((l) => l.purchasable);
  if (buyable.length) {
    let discount = null;
    if (discountCode) {
      try {
        discount = await findDiscount(pool, discountCode, customerId);
      } catch (err) {
        if (err instanceof AppError) discountError = { code: err.code, message: err.message };
        else throw err;
      }
    }
    try {
      quote = await quoteLines(buyable, discount);
    } catch (err) {
      if (!(err instanceof AppError) || err.status !== 503) throw err;
      warnings.push('Discounts and shipping cannot be calculated right now; they will be confirmed at checkout.');
    }
  }
  await pool.query(`UPDATE carts SET updated_at = now() WHERE id = $1`, [cartId]);
  return {
    id: cartId,
    items: lines.map((l) => ({
      skuId: l.sku_id,
      skuCode: l.sku_code,
      attributes: l.attributes,
      productId: l.product_id,
      productTitle: l.product_title,
      productSlug: l.product_slug,
      sellerId: l.seller_id,
      sellerName: l.seller_name,
      unitPriceCents: l.price_cents,
      quantity: l.quantity,
      available: l.available,
      purchasable: l.purchasable,
    })),
    quote,
    discountError,
    warnings,
  };
}

export const cartRoutes = Router();
cartRoutes.use(requirePermission('cart:use'));

cartRoutes.get('/', validate({ query: z.object({ discountCode: z.string().trim().max(20).optional() }) }), async (req, res) => {
  sendData(res, await cartView(req.auth!.userId, (req.valid.query as { discountCode?: string }).discountCode || undefined));
});

const itemSchema = z.object({ skuId: uuid, quantity: z.coerce.number().int().min(1, 'At least 1.').max(10, 'At most 10 per item.') });

/** Sets the quantity of a SKU in the cart (adds the line if missing). */
cartRoutes.put('/items', validate({ body: itemSchema }), async (req, res) => {
  const { skuId, quantity } = req.valid.body as z.infer<typeof itemSchema>;
  const customerId = req.auth!.userId;
  await withTransaction(async (db) => {
    const sku = await db.query<{ purchasable: boolean; available: number; product_id: string }>(
      `SELECT (k.active AND p.status = 'active' AND s.status = 'approved') AS purchasable, p.id AS product_id,
              coalesce((SELECT sum(on_hand - reserved) FROM stock_levels WHERE sku_id = k.id), 0)::int AS available
         FROM skus k JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = k.seller_id WHERE k.id = $1`,
      [skuId],
    );
    const s = sku.rows[0];
    if (!s || !s.purchasable) throw notFound('Product');
    if (s.available < quantity)
      throw new AppError(409, 'INSUFFICIENT_STOCK', s.available ? `Only ${s.available} available.` : 'This item is out of stock.', {
        available: s.available,
      });
    const cartId = (await activeCartId(db, customerId))!;
    await db.query(
      `INSERT INTO cart_items (cart_id, sku_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (cart_id, sku_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [cartId, skuId, quantity],
    );
    await db.query(`UPDATE carts SET updated_at = now(), reminded_at = NULL WHERE id = $1`, [cartId]);
    await db.query(`INSERT INTO product_events (user_id, product_id, kind) VALUES ($1, $2, 'add_to_cart')`, [customerId, s.product_id]);
  });
  sendData(res, await cartView(customerId));
});

cartRoutes.delete('/items/:skuId', validate({ params: z.object({ skuId: uuid }) }), async (req, res) => {
  const cartId = await activeCartId(pool, req.auth!.userId, false);
  if (cartId)
    await pool.query('DELETE FROM cart_items WHERE cart_id = $1 AND sku_id = $2', [cartId, (req.valid.params as { skuId: string }).skuId]);
  sendData(res, await cartView(req.auth!.userId));
});

/** Marks carts untouched for CART_ABANDON_HOURS as abandoned and sends one reminder (deduplicated). */
export async function abandonStaleCarts(hours: number) {
  const { queueNotification } = await import('../../lib/notify.js');
  return withTransaction(async (db) => {
    const { rows } = await db.query<{ id: string; customer_id: string; items: number }>(
      `UPDATE carts c SET status = 'abandoned', reminded_at = now()
        WHERE c.status = 'active' AND c.updated_at < now() - make_interval(hours => $1)
          AND EXISTS (SELECT 1 FROM cart_items ci WHERE ci.cart_id = c.id)
        RETURNING c.id, c.customer_id, (SELECT count(*)::int FROM cart_items WHERE cart_id = c.id) AS items`,
      [hours],
    );
    for (const c of rows)
      await queueNotification(db, {
        userId: c.customer_id,
        template: 'cart.abandoned',
        subject: 'You left items in your cart',
        body: `You have ${c.items} item(s) waiting in your MarketSphere cart. Stock is not held, so popular items may sell out.`,
        dedupeKey: `cart-abandoned:${c.id}`,
      });
    return rows.length;
  });
}
