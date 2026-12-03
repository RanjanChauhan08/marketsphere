/**
 * Checkout, payment and order lifecycle.
 *
 *   cart ──checkout──► order pending_payment + stock reservations (expire after RESERVATION_MINUTES)
 *        ──payment succeeded (webhook OR confirm response, whichever arrives first)──► paid, stock committed
 *        ──expiry / cancel──► cancelled, reservations released, discount use returned
 *
 * Idempotency, end to end:
 *  - "Place order" carries an Idempotency-Key (orders.checkout_key, unique per customer): a retry returns
 *    the same order; it never creates a second one or reserves twice.
 *  - The payment intent is created with key `order-<id>`, so there is one intent per order.
 *  - applyPaymentSucceeded() locks the payment and order rows; a second (duplicate/out-of-order) event
 *    finds the payment already succeeded and changes nothing. The partial unique index
 *    payments_one_success_per_order is the database backstop.
 */
import { env } from '../../config/env.js';
import type { Db } from '../../db/pool.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { checkoutOutcomes } from '../../lib/metrics.js';
import { queueNotification } from '../../lib/notify.js';
import { emit } from '../../lib/outbox.js';
import { visibleOrder } from '../../lib/ownership.js';
import { sandpay, type PaymentIntent } from '../../lib/providers.js';
import { assertTransition, ORDER } from '../../lib/state.js';
import { formatInr, type Address } from '../../lib/validation.js';
import { applyMovement, commitReservation, releaseReservation, reserve } from '../inventory/service.js';
import { activeCartId } from './cart.js';
import { findDiscount, loadCartLines, quoteLines } from './pricing.js';
import { requestRefund } from './refunds.js';

export interface CheckoutInput {
  address: Address;
  discountCode?: string;
  expectedTotalCents?: number;
}

async function existingOrder(db: Db, customerId: string, key: string) {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM orders WHERE customer_id = $1 AND checkout_key = $2', [customerId, key]);
  return rows[0]?.id ?? null;
}

export async function checkout(actor: Actor, key: string, input: CheckoutInput) {
  const customerId = actor.actorId;
  const replay = await existingOrder(pool, customerId, key);
  if (replay) return { order: await orderDetail(actor, replay), replayed: true };

  const cartId = await activeCartId(pool, customerId, false);
  const lines = cartId ? await loadCartLines(pool, cartId) : [];
  if (!lines.length) throw new AppError(422, 'CART_EMPTY', 'Your cart is empty.');
  const unavailable = lines.filter((l) => !l.purchasable);
  if (unavailable.length)
    throw new AppError(409, 'ITEM_UNAVAILABLE', `Remove unavailable items first: ${unavailable.map((l) => l.product_title).join(', ')}.`);

  // Price with the authoritative rules, outside the transaction (no locks held during the HTTP call).
  const preview = input.discountCode ? await findDiscount(pool, input.discountCode, customerId) : null;
  const quote = await quoteLines(lines, preview);
  if (preview && !quote.discount?.applied)
    throw new AppError(422, 'DISCOUNT_NOT_APPLICABLE', quote.discount?.reason ?? 'This code does not apply to your cart.');
  if (input.expectedTotalCents !== undefined && input.expectedTotalCents !== quote.totalCents) {
    checkoutOutcomes.inc({ outcome: 'price_changed' });
    throw new AppError(409, 'PRICE_CHANGED', `The total is now ${formatInr(quote.totalCents)}. Please review your order.`, { quote });
  }

  let orderId: string;
  try {
    orderId = await withTransaction(async (db) => {
      // Discount use is counted under a row lock, so concurrent checkouts cannot exceed either limit.
      const discount = input.discountCode ? await findDiscount(db, input.discountCode, customerId, true) : null;
      if (discount && preview && (discount.value !== preview.value || discount.kind !== preview.kind))
        throw new AppError(409, 'PRICE_CHANGED', 'The discount changed while you were checking out. Please review your order.');
      // Prices must still be the ones that were quoted (a seller may have changed one a moment ago).
      const fresh = await loadCartLines(db, cartId!);
      if (
        fresh.length !== lines.length ||
        fresh.some((f, i) => f.price_cents !== lines[i]!.price_cents || f.quantity !== lines[i]!.quantity || !f.purchasable)
      )
        throw new AppError(409, 'PRICE_CHANGED', 'Your cart changed while you were checking out. Please review your order.');

      const order = await db.query<{ id: string; number: string }>(
        `INSERT INTO orders (customer_id, checkout_key, shipping_address, subtotal_cents, discount_cents, shipping_cents, total_cents, discount_id, payment_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(mins => $9)) RETURNING id, number`,
        [
          customerId,
          key,
          JSON.stringify(input.address),
          quote.subtotalCents,
          quote.discountCents,
          quote.shippingCents,
          quote.totalCents,
          discount?.id ?? null,
          env.RESERVATION_MINUTES,
        ],
      );
      const id = order.rows[0]!.id;

      const sellerOrderIds = new Map<string, string>();
      for (const s of quote.sellers) {
        const so = await db.query<{ id: string }>(
          `INSERT INTO seller_orders (order_id, seller_id, subtotal_cents, discount_cents, commission_cents) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [id, s.sellerId, s.subtotalCents, s.discountCents, s.commissionCents],
        );
        sellerOrderIds.set(s.sellerId, so.rows[0]!.id);
      }
      // Reserve in a fixed order (by SKU id) so two checkouts sharing SKUs cannot deadlock.
      for (const l of [...lines].sort((a, b) => a.sku_id.localeCompare(b.sku_id))) {
        const q = quote.lines.find((x) => x.lineId === l.sku_id)!;
        const { warehouseId } = await reserve(db, { skuId: l.sku_id, qty: l.quantity, orderId: id, orderItemKey: `${id}:${l.sku_id}` });
        const item = await db.query<{ id: string }>(
          `INSERT INTO order_items (order_id, seller_order_id, seller_id, sku_id, warehouse_id, product_title, sku_code, quantity, unit_price_cents,
                                    discount_cents, line_total_cents, commission_rate_bps, commission_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
          [
            id,
            sellerOrderIds.get(l.seller_id),
            l.seller_id,
            l.sku_id,
            warehouseId,
            l.product_title,
            l.sku_code,
            l.quantity,
            l.price_cents,
            q.discountCents,
            q.lineTotalCents,
            l.commission_rate_bps,
            q.commissionCents,
          ],
        );
        await db.query(
          `INSERT INTO reservations (order_id, order_item_id, sku_id, warehouse_id, quantity, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6))`,
          [id, item.rows[0]!.id, l.sku_id, warehouseId, l.quantity, env.RESERVATION_MINUTES],
        );
      }
      if (discount) {
        await db.query('UPDATE discounts SET redemptions_count = redemptions_count + 1 WHERE id = $1', [discount.id]);
        await db.query(`INSERT INTO discount_redemptions (discount_id, customer_id, order_id, amount_cents) VALUES ($1, $2, $3, $4)`, [
          discount.id,
          customerId,
          id,
          quote.discountCents,
        ]);
      }
      await db.query(`UPDATE carts SET status = 'converted', updated_at = now() WHERE id = $1`, [cartId]);
      await recordAudit(db, actor, {
        action: 'order.placed',
        entityType: 'order',
        entityId: id,
        after: { number: order.rows[0]!.number, total: quote.totalCents },
      });
      return id;
    });
  } catch (err) {
    // Two identical requests at once: the loser hits the (customer, checkout_key) unique index.
    if ((err as { code?: string; constraint?: string }).constraint === 'orders_customer_id_checkout_key_key') {
      const id = await existingOrder(pool, customerId, key);
      if (id) return { order: await orderDetail(actor, id), replayed: true };
    }
    checkoutOutcomes.inc({ outcome: err instanceof AppError ? err.code.toLowerCase() : 'error' });
    throw err;
  }
  checkoutOutcomes.inc({ outcome: 'placed' });
  // Create the payment intent after commit. If the provider is down the order stays pending and the
  // customer can retry payment; stock is held until the reservation expires.
  await ensurePaymentIntent(orderId).catch((err) =>
    logger.warn({ orderId, err: (err as Error).message }, 'payment intent not created yet'),
  );
  return { order: await orderDetail(actor, orderId), replayed: false };
}

/** One payment intent per order (idempotency key `order-<id>`), recorded in payments. */
export async function ensurePaymentIntent(orderId: string) {
  const existing = await pool.query('SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at LIMIT 1', [orderId]);
  if (existing.rows[0]) return existing.rows[0];
  const { rows } = await pool.query<{ id: string; number: string; total_cents: number; status: string }>(
    'SELECT id, number, total_cents, status FROM orders WHERE id = $1',
    [orderId],
  );
  const o = rows[0];
  if (!o) throw notFound('Order');
  if (o.status !== 'pending_payment') throw conflict('ORDER_NOT_PAYABLE', 'This order cannot be paid.');
  const intent = await sandpay.createIntent({ amountCents: Number(o.total_cents), orderId: o.id, orderNumber: o.number }, `order-${o.id}`);
  const ins = await pool.query(
    `INSERT INTO payments (order_id, provider_payment_id, amount_cents, status) VALUES ($1, $2, $3, 'requires_payment')
     ON CONFLICT (provider_payment_id) DO NOTHING RETURNING *`,
    [o.id, intent.id, o.total_cents],
  );
  return ins.rows[0] ?? (await pool.query('SELECT * FROM payments WHERE provider_payment_id = $1', [intent.id])).rows[0];
}

/** Only the sandbox's published TEST card numbers are accepted; real card numbers are refused outright. */
export const TEST_CARDS = ['4242424242424242', '4000000000000002', '4000000000009995', '4000000000000259'];

export async function payOrder(
  actor: Actor,
  orderId: string,
  card: { number: string; expMonth: number; expYear: number; cvc: string },
  attemptKey: string,
) {
  const order = await visibleOrder(pool, actor, orderId);
  if (order.customer_id !== actor.actorId) throw notFound('Order');
  if (order.status !== 'pending_payment') throw conflict('ORDER_NOT_PAYABLE', `This order is ${order.status.replace('_', ' ')}.`);
  if (new Date(order.payment_expires_at).getTime() < Date.now())
    throw conflict('ORDER_EXPIRED', 'The time to pay for this order has run out and the items were released. Please check out again.');
  if (!TEST_CARDS.includes(card.number))
    throw new AppError(422, 'TEST_CARD_REQUIRED', 'This is a sandbox: use one of the test card numbers shown on the payment page.', {
      fields: { cardNumber: ['Use a sandbox test card.'] },
    });
  const payment = await ensurePaymentIntent(orderId);
  // The client's Idempotency-Key identifies the attempt: a retried request reuses it, so the provider
  // treats it as the same confirmation and never charges twice.
  const intent = await sandpay.confirm(payment.provider_payment_id, card, `confirm-${payment.id}-${attemptKey}`.slice(0, 100));
  // Apply the result now as well as via the webhook: both paths are idempotent, whichever comes first wins.
  if (intent.status === 'succeeded') await applyPaymentSucceeded(intent, 'confirm_response');
  else if (intent.status === 'failed') await applyPaymentFailed(intent);
  return { status: intent.status, failureCode: intent.failureCode ?? null, order: await orderDetail(actor, orderId) };
}

export type ApplyResult = { outcome: 'applied' | 'ignored'; detail: string };

export async function applyPaymentSucceeded(intent: Pick<PaymentIntent, 'id' | 'amount' | 'currency'>, via: string): Promise<ApplyResult> {
  return withTransaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM payments WHERE provider_payment_id = $1 FOR UPDATE', [intent.id]);
    const payment = rows[0];
    if (!payment) return { outcome: 'ignored', detail: 'unknown payment intent' };
    if (payment.status === 'succeeded') return { outcome: 'ignored', detail: 'duplicate: payment already succeeded' };
    if (Number(intent.amount) !== Number(payment.amount_cents) || intent.currency !== payment.currency)
      throw new AppError(422, 'PAYMENT_AMOUNT_MISMATCH', 'Provider amount does not match the order amount.', { paymentId: payment.id });

    const ord = await db.query('SELECT id, number, status, customer_id, total_cents FROM orders WHERE id = $1 FOR UPDATE', [
      payment.order_id,
    ]);
    const order = ord.rows[0];
    await db.query(
      `UPDATE payments SET status = 'succeeded', succeeded_at = now(), failure_code = NULL, updated_at = now() WHERE id = $1`,
      [payment.id],
    );

    if (order.status === 'pending_payment') {
      const res = await db.query<{ id: string }>(`SELECT id FROM reservations WHERE order_id = $1 AND status = 'active' ORDER BY sku_id`, [
        order.id,
      ]);
      for (const r of res.rows) await commitReservation(db, r.id);
      await db.query(`UPDATE orders SET status = 'paid', paid_at = now(), version = version + 1, updated_at = now() WHERE id = $1`, [
        order.id,
      ]);
      await db.query(
        `UPDATE seller_orders SET status = 'to_fulfil', version = version + 1, updated_at = now() WHERE order_id = $1 AND status = 'awaiting_payment'`,
        [order.id],
      );
      await db.query(
        `INSERT INTO product_events (user_id, product_id, kind) SELECT $2, k.product_id, 'purchase' FROM order_items oi JOIN skus k ON k.id = oi.sku_id WHERE oi.order_id = $1`,
        [order.id, order.customer_id],
      );
      await recordAudit(
        db,
        { actorId: null, requestId: via },
        { action: 'order.paid', entityType: 'order', entityId: order.id, after: { paymentId: payment.id, via } },
      );
      await emit(db, 'order.paid', { orderId: order.id });
      return { outcome: 'applied', detail: 'order paid' };
    }
    // Payment arrived for an order that already expired and released its stock (INC-3): the money is
    // returned automatically, once (idempotency key derived from the payment).
    await recordAudit(
      db,
      { actorId: null, requestId: via },
      {
        action: 'payment.late_for_closed_order',
        entityType: 'payment',
        entityId: payment.id,
        after: { orderStatus: order.status },
      },
    );
    await requestRefund(db, null, {
      orderId: order.id,
      amountCents: Number(payment.amount_cents),
      reason: 'Payment received after the order had expired',
      idempotencyKey: `auto-late-payment-${payment.id}`,
    });
    return { outcome: 'applied', detail: `late payment for ${order.status} order: refund requested` };
  });
}

export async function applyPaymentFailed(intent: Pick<PaymentIntent, 'id' | 'failureCode'>): Promise<ApplyResult> {
  const res = await pool.query(
    `UPDATE payments SET failure_code = $2, updated_at = now() WHERE provider_payment_id = $1 AND status IN ('requires_payment', 'processing') RETURNING id`,
    [intent.id, intent.failureCode ?? 'declined'],
  );
  return res.rowCount ? { outcome: 'applied', detail: 'payment attempt failed' } : { outcome: 'ignored', detail: 'payment not open' };
}

/**
 * Cancels an order in one transaction: releases unpaid reservations, or (for a paid order with no
 * shipment yet) puts the stock back and refunds the payment. Discount use is returned.
 */
export async function cancelOrder(db: Db, actor: Actor | null, orderId: string, reason: string) {
  const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const order = rows[0];
  if (!order) throw notFound('Order');
  assertTransition(ORDER, 'order', order.status, 'cancelled');
  if (order.status === 'paid') {
    const shipped = await db.query(`SELECT 1 FROM shipments WHERE order_id = $1 LIMIT 1`, [orderId]);
    if (shipped.rowCount) throw conflict('ALREADY_SHIPPING', 'Part of this order is already being shipped. Request a return instead.');
    const items = await db.query<{ id: string; sku_id: string; warehouse_id: string; quantity: number }>(
      'SELECT id, sku_id, warehouse_id, quantity FROM order_items WHERE order_id = $1',
      [orderId],
    );
    for (const i of items.rows)
      await applyMovement(db, {
        skuId: i.sku_id,
        warehouseId: i.warehouse_id,
        kind: 'return_restock',
        onHandDelta: i.quantity,
        reservedDelta: 0,
        idempotencyKey: `cancel-restock:${i.id}`,
        reason: 'order cancelled before shipment',
        referenceType: 'order',
        referenceId: orderId,
      });
    await requestRefund(db, actor, {
      orderId,
      amountCents: Number(order.total_cents),
      reason: `Order cancelled: ${reason}`,
      idempotencyKey: `cancel-${orderId}`,
    });
  } else {
    const res = await db.query<{ id: string }>(`SELECT id FROM reservations WHERE order_id = $1 AND status = 'active' ORDER BY sku_id`, [
      orderId,
    ]);
    for (const r of res.rows) await releaseReservation(db, r.id, actor ? 'released' : 'expired');
  }
  const red = await db.query<{ discount_id: string }>(
    `UPDATE discount_redemptions SET status = 'reversed' WHERE order_id = $1 AND status = 'active' RETURNING discount_id`,
    [orderId],
  );
  for (const r of red.rows)
    await db.query('UPDATE discounts SET redemptions_count = redemptions_count - 1 WHERE id = $1 AND redemptions_count > 0', [
      r.discount_id,
    ]);
  await db.query(`UPDATE orders SET status = 'cancelled', cancel_reason = $2, version = version + 1, updated_at = now() WHERE id = $1`, [
    orderId,
    reason.slice(0, 200),
  ]);
  await db.query(`UPDATE seller_orders SET status = 'cancelled', version = version + 1, updated_at = now() WHERE order_id = $1`, [orderId]);
  await recordAudit(db, actor ?? { actorId: null }, {
    action: 'order.cancelled',
    entityType: 'order',
    entityId: orderId,
    before: { status: order.status },
    after: { reason },
  });
  await emit(db, 'order.cancelled', { orderId, wasPaid: order.status === 'paid' });
}

/** Releases stock held by unpaid orders whose payment window has passed. SKIP LOCKED: safe with many workers. */
/**
 * Payment/order mismatch guard (incident INC-3): before an unpaid order is cancelled, ask SandPay whether
 * the customer actually paid. A lost or delayed `payment_intent.succeeded` webhook would otherwise cancel a
 * paid order and release its stock. Provider errors leave the order alone until the next run.
 */
export async function reconcilePendingPayments(limit = 50) {
  const { rows } = await pool.query<{ provider_payment_id: string }>(
    `SELECT p.provider_payment_id FROM payments p JOIN orders o ON o.id = p.order_id
      WHERE o.status = 'pending_payment' AND p.status IN ('requires_payment', 'processing') AND p.provider_payment_id IS NOT NULL
        AND (o.payment_expires_at < now() + interval '1 minute' OR p.updated_at < now() - interval '2 minutes')
      ORDER BY o.payment_expires_at LIMIT $1`,
    [limit],
  );
  let recovered = 0;
  for (const r of rows) {
    try {
      const intent = await sandpay.getIntent(r.provider_payment_id);
      if (intent.status === 'succeeded') {
        const res = await applyPaymentSucceeded(intent, 'reconciler');
        if (res.outcome === 'applied') recovered += 1;
      }
    } catch (err) {
      logger.warn({ intent: r.provider_payment_id, err: (err as Error).message }, 'payment reconciliation skipped');
    }
  }
  return recovered;
}

export async function expireUnpaidOrders(limit = 100) {
  await reconcilePendingPayments();
  let expired = 0;
  for (;;) {
    const n = await withTransaction(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM orders WHERE status = 'pending_payment' AND payment_expires_at < now() ORDER BY payment_expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      for (const r of rows) await cancelOrder(db, null, r.id, 'payment not completed in time');
      return rows.length;
    });
    expired += n;
    if (n < limit) return expired;
  }
}

export async function orderDetail(actor: Actor, orderId: string) {
  const order = await visibleOrder(pool, actor, orderId);
  const [items, sellerOrders, payment, shipments, refunds, returns] = await Promise.all([
    pool.query(
      `SELECT oi.id, oi.seller_order_id, oi.sku_id, oi.product_title, oi.sku_code, oi.quantity, oi.unit_price_cents::int, oi.discount_cents::int,
              oi.line_total_cents::int, oi.shipped_qty, oi.returned_qty, p.slug AS product_slug, s.display_name AS seller_name,
              EXISTS (SELECT 1 FROM reviews r WHERE r.order_item_id = oi.id) AS reviewed,
              EXISTS (SELECT 1 FROM shipment_items si JOIN shipments sh ON sh.id = si.shipment_id WHERE si.order_item_id = oi.id AND sh.status = 'delivered') AS delivered
         FROM order_items oi JOIN skus k ON k.id = oi.sku_id JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = oi.seller_id
        WHERE oi.order_id = $1 ORDER BY s.display_name, oi.product_title`,
      [orderId],
    ),
    pool.query(
      `SELECT so.id, so.seller_id, s.display_name AS seller_name, so.status, so.subtotal_cents::int, so.discount_cents::int FROM seller_orders so
         JOIN sellers s ON s.id = so.seller_id WHERE so.order_id = $1 ORDER BY s.display_name`,
      [orderId],
    ),
    pool.query(
      `SELECT id, provider_payment_id, status, amount_cents::int, refunded_cents::int, failure_code, succeeded_at FROM payments WHERE order_id = $1 ORDER BY created_at LIMIT 1`,
      [orderId],
    ),
    pool.query(
      `SELECT sh.id, sh.seller_order_id, sh.status, sh.tracking_number, sh.carrier, sh.created_at, sh.delivered_at,
              coalesce((SELECT json_agg(json_build_object('status', e.status, 'description', e.description, 'occurredAt', e.occurred_at) ORDER BY e.seq)
                          FROM shipment_events e WHERE e.shipment_id = sh.id), '[]') AS events,
              coalesce((SELECT json_agg(json_build_object('orderItemId', si.order_item_id, 'quantity', si.quantity)) FROM shipment_items si WHERE si.shipment_id = sh.id), '[]') AS items
         FROM shipments sh WHERE sh.order_id = $1 ORDER BY sh.created_at`,
      [orderId],
    ),
    pool.query(
      `SELECT id, amount_cents::int, status, reason, created_at, completed_at FROM refunds WHERE order_id = $1 ORDER BY created_at`,
      [orderId],
    ),
    pool.query(
      `SELECT id, number, order_item_id, quantity, reason, status, refund_cents::int, created_at FROM returns WHERE order_id = $1 ORDER BY created_at`,
      [orderId],
    ),
  ]);
  return {
    ...order,
    items: items.rows,
    sellerOrders: sellerOrders.rows,
    payment: payment.rows[0] ?? null,
    shipments: shipments.rows,
    refunds: refunds.rows,
    returns: returns.rows,
  };
}

/** After payment: confirmation to the customer and a "new order" email to each seller. Idempotent. */
export async function notifyOrderPaid(orderId: string) {
  const { rows } = await pool.query<{ number: string; customer_id: string; total_cents: number }>(
    'SELECT number, customer_id, total_cents FROM orders WHERE id = $1',
    [orderId],
  );
  const o = rows[0];
  if (!o) return { skipped: true };
  await withTransaction(async (db) => {
    await queueNotification(db, {
      userId: o.customer_id,
      template: 'order.paid',
      subject: `Order ${o.number} confirmed`,
      body: `Thank you! We received your payment of ${formatInr(Number(o.total_cents))} for order ${o.number}. We'll email you when it ships.`,
      dedupeKey: `order-paid:${orderId}`,
    });
    const sellers = await db.query<{ owner_user_id: string; seller_order_id: string }>(
      `SELECT s.owner_user_id, so.id AS seller_order_id FROM seller_orders so JOIN sellers s ON s.id = so.seller_id WHERE so.order_id = $1`,
      [orderId],
    );
    for (const s of sellers.rows)
      await queueNotification(db, {
        userId: s.owner_user_id,
        template: 'seller.new_order',
        subject: `New order ${o.number}`,
        body: `You have a new paid order (${o.number}) to fulfil. See your seller portal.`,
        dedupeKey: `seller-new-order:${s.seller_order_id}`,
      });
  });
  return { queued: true };
}

export async function notifyOrderCancelled(orderId: string) {
  const { rows } = await pool.query<{ number: string; customer_id: string; cancel_reason: string }>(
    'SELECT number, customer_id, cancel_reason FROM orders WHERE id = $1 AND status = $2',
    [orderId, 'cancelled'],
  );
  const o = rows[0];
  if (!o) return { skipped: true };
  await queueNotification(pool, {
    userId: o.customer_id,
    template: 'order.cancelled',
    subject: `Order ${o.number} cancelled`,
    body: `Order ${o.number} was cancelled (${o.cancel_reason}). Any payment is refunded automatically.`,
    dedupeKey: `order-cancelled:${orderId}`,
  });
  return { queued: true };
}
