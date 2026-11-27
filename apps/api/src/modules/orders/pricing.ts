/**
 * Cart pricing. The Python engine (services/engine) is the single owner of the pricing rules (discount
 * eligibility, allocation across lines, shipping, commission); this module gathers the authoritative
 * inputs from PostgreSQL (current prices, the discount's rules, commission rates) and checks the
 * engine's answer before it is used. Prices sent by the browser are never trusted.
 */
import { env } from '../../config/env.js';
import type { Db } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { engine } from '../../lib/providers.js';

export interface CartLine {
  sku_id: string;
  quantity: number;
  sku_code: string;
  price_cents: number;
  product_id: string;
  product_title: string;
  product_slug: string;
  seller_id: string;
  seller_name: string;
  commission_rate_bps: number;
  purchasable: boolean;
  available: number;
  attributes: Record<string, string>;
}

export interface DiscountRule {
  id: string;
  code: string;
  kind: 'percent' | 'fixed' | 'free_shipping';
  value: number;
  seller_id: string | null;
  min_subtotal_cents: number;
  max_discount_cents: number | null;
  max_redemptions: number | null;
  redemptions_count: number;
  per_customer_limit: number;
}

export interface Quote {
  lines: { lineId: string; discountCents: number; lineTotalCents: number; commissionCents: number }[];
  sellers: {
    sellerId: string;
    subtotalCents: number;
    discountCents: number;
    shippingCents: number;
    shippingDiscountCents: number;
    commissionCents: number;
  }[];
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  discount: { code: string; applied: boolean; reason: string | null; amountCents: number } | null;
}

/** The customer's cart with live prices, availability and whether each item can still be bought. */
export async function loadCartLines(db: Db, cartId: string): Promise<CartLine[]> {
  const { rows } = await db.query<CartLine>(
    `SELECT ci.sku_id, ci.quantity, k.sku_code, k.price_cents::int, k.attributes, p.id AS product_id, p.title AS product_title, p.slug AS product_slug,
            s.id AS seller_id, s.display_name AS seller_name, coalesce(c.commission_rate_bps, s.commission_rate_bps) AS commission_rate_bps,
            (k.active AND p.status = 'active' AND s.status = 'approved') AS purchasable,
            coalesce((SELECT sum(on_hand - reserved) FROM stock_levels WHERE sku_id = k.id), 0)::int AS available
       FROM cart_items ci JOIN skus k ON k.id = ci.sku_id JOIN products p ON p.id = k.product_id
       JOIN sellers s ON s.id = k.seller_id JOIN categories c ON c.id = p.category_id
      WHERE ci.cart_id = $1 ORDER BY ci.added_at, ci.sku_id`,
    [cartId],
  );
  return rows;
}

/** A usable discount code, or a clear reason it cannot be used (the reason is shown to the customer). */
export async function findDiscount(db: Db, code: string, customerId: string, forUpdate = false): Promise<DiscountRule> {
  const { rows } = await db.query(
    `SELECT d.*, (d.starts_at <= now() AND (d.ends_at IS NULL OR d.ends_at > now())) AS in_window,
            (d.seller_id IS NULL OR EXISTS (SELECT 1 FROM sellers s WHERE s.id = d.seller_id AND s.status = 'approved')) AS seller_ok
       FROM discounts d WHERE d.code = $1 ${forUpdate ? 'FOR UPDATE OF d' : ''}`,
    [code],
  );
  const d = rows[0];
  if (!d || !d.active || !d.seller_ok) throw new AppError(422, 'DISCOUNT_INVALID', 'This discount code is not valid.');
  if (!d.in_window) throw new AppError(422, 'DISCOUNT_EXPIRED', 'This discount code has expired or has not started yet.');
  if (d.max_redemptions !== null && d.redemptions_count >= d.max_redemptions)
    throw new AppError(422, 'DISCOUNT_EXHAUSTED', 'This discount code has been fully used.');
  const used = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM discount_redemptions WHERE discount_id = $1 AND customer_id = $2 AND status = 'active'`,
    [d.id, customerId],
  );
  if (used.rows[0]!.n >= d.per_customer_limit)
    throw new AppError(422, 'DISCOUNT_ALREADY_USED', 'You have already used this discount code.');
  return d as DiscountRule;
}

export async function quoteLines(lines: CartLine[], discount: DiscountRule | null): Promise<Quote> {
  const quote = await engine<Quote>('/v1/pricing/quote', {
    lines: lines.map((l) => ({
      lineId: l.sku_id,
      sellerId: l.seller_id,
      unitPriceCents: l.price_cents,
      quantity: l.quantity,
      commissionRateBps: l.commission_rate_bps,
    })),
    discount: discount
      ? {
          code: discount.code,
          kind: discount.kind,
          value: discount.value,
          sellerId: discount.seller_id,
          minSubtotalCents: Number(discount.min_subtotal_cents),
          maxDiscountCents: discount.max_discount_cents === null ? null : Number(discount.max_discount_cents),
        }
      : null,
    shipping: { feeCents: env.SHIPPING_FEE_CENTS, freeFromCents: env.FREE_SHIPPING_FROM_CENTS },
  });
  assertConsistent(lines, quote);
  return quote;
}

/** Defence in depth: the engine's numbers must add up before money depends on them. */
function assertConsistent(lines: CartLine[], q: Quote) {
  const subtotal = lines.reduce((s, l) => s + l.price_cents * l.quantity, 0);
  const lineDiscounts = q.lines.reduce((s, l) => s + l.discountCents, 0);
  const shippingDiscounts = q.sellers.reduce((s, x) => s + x.shippingDiscountCents, 0);
  const ok =
    q.subtotalCents === subtotal &&
    q.lines.length === lines.length &&
    q.lines.every((ql) => {
      const l = lines.find((x) => x.sku_id === ql.lineId);
      return l && ql.discountCents >= 0 && ql.lineTotalCents === l.price_cents * l.quantity - ql.discountCents && ql.commissionCents >= 0;
    }) &&
    q.discountCents === lineDiscounts + shippingDiscounts &&
    q.totalCents === q.subtotalCents - q.discountCents + q.shippingCents &&
    q.totalCents > 0;
  if (!ok)
    throw new AppError(503, 'PRICING_INCONSISTENT', 'Prices could not be confirmed right now. Nothing was charged; please try again.');
}
