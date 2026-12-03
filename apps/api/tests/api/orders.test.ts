/** Order lifecycle: expiry, cancellation, partial fulfilment, tracking callbacks, returns, refunds, reviews. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { expireUnpaidOrders } from '../../src/modules/orders/service.js';
import { reconcileShipments } from '../../src/modules/fulfilment/service.js';
import {
  addToCart,
  api,
  ASHA,
  bearer,
  checkout,
  drainOutbox,
  freshSku,
  key,
  newCustomer,
  paidOrder,
  sandbox,
  signed,
  stock,
  TECH,
  URBAN,
  waitFor,
  WH_BLR,
  WH_DEL,
} from '../helpers.js';

async function ship(orderItems: { id: string; seller_order_id: string; quantity: number }[], qty?: number, who = WH_BLR) {
  return api()
    .post('/api/v1/warehouse/shipments')
    .set(await bearer(who))
    .set('Idempotency-Key', key())
    .send({
      sellerOrderId: orderItems[0]!.seller_order_id,
      items: orderItems.map((i) => ({ orderItemId: i.id, quantity: qty ?? i.quantity })),
    });
}

async function providerShipment(shipmentId: string) {
  await drainOutbox(); // buys the label from SandShip
  const { rows } = await pool.query('SELECT provider_shipment_id, tracking_number, status FROM shipments WHERE id = $1', [shipmentId]);
  return rows[0] as { provider_shipment_id: string; tracking_number: string; status: string };
}

const shipEvent = (id: string, providerId: string, seq: number, status: string) => ({
  id,
  type: 'shipment.updated',
  data: { id: providerId, seq, status, description: status, occurredAt: new Date().toISOString() },
});

/** Delivers a shipment by advancing it in SandShip and waiting for the signed callbacks. */
async function deliver(shipmentId: string) {
  const p = await providerShipment(shipmentId);
  for (let i = 0; i < 3; i++) await sandbox(`/ship/v1/shipments/${p.provider_shipment_id}/advance`, {});
  await waitFor(async () => (await pool.query(`SELECT 1 FROM shipments WHERE id = $1 AND status = 'delivered'`, [shipmentId])).rowCount);
}

describe('unpaid orders', () => {
  it('a paid order whose webhook was lost is reconciled with SandPay instead of being cancelled (INC-3)', async () => {
    const sku = await freshSku(2, 50_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    await sandbox('/_sandbox/faults', { webhooks_drop: true });
    try {
      const paid = await api()
        .post(`/api/v1/orders/${o.body.data.id}/pay`)
        .set(await bearer(c))
        .set('Idempotency-Key', key())
        .send({ cardNumber: '4000000000000259', expMonth: 12, expYear: 2099, cvc: '123' }); // succeeds asynchronously
      expect(paid.status).toBeLessThan(300);
      expect(paid.body.data.status).toBe('processing');
      await new Promise((r) => setTimeout(r, 1500)); // SandPay finishes the charge; its webhook is dropped
    } finally {
      await sandbox('/_sandbox/faults', { webhooks_drop: false });
    }
    // The customer was charged, but no webhook arrived: the order still looks unpaid and its window ends.
    const before = await pool.query(`SELECT status FROM orders WHERE id = $1`, [o.body.data.id]);
    expect(before.rows[0].status).toBe('pending_payment');
    await pool.query(`UPDATE orders SET payment_expires_at = now() - interval '1 minute' WHERE id = $1`, [o.body.data.id]);
    await expireUnpaidOrders();
    const after = await pool.query(
      `SELECT o.status, p.status AS payment FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = $1`,
      [o.body.data.id],
    );
    expect(after.rows[0]).toEqual({ status: 'paid', payment: 'succeeded' });
    expect(await stock(sku.skuId)).toEqual({ on_hand: 1, reserved: 0 }); // committed, not released
  });

  it('expire after the payment window: stock and discount use are given back', async () => {
    const sku = await freshSku(3, 60_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 2);
    const o = await checkout(c, { discountCode: 'WELCOME10' });
    expect(await stock(sku.skuId)).toEqual({ on_hand: 3, reserved: 2 });
    await pool.query(`UPDATE orders SET payment_expires_at = now() - interval '1 minute' WHERE id = $1`, [o.body.data.id]);
    expect(await expireUnpaidOrders()).toBeGreaterThanOrEqual(1);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 3, reserved: 0 });
    const detail = await api()
      .get(`/api/v1/orders/${o.body.data.id}`)
      .set(await bearer(c));
    expect(detail.body.data.status).toBe('cancelled');
    const red = await pool.query('SELECT status FROM discount_redemptions WHERE order_id = $1', [o.body.data.id]);
    expect(red.rows[0].status).toBe('reversed');
    // The customer can use the code again because the order never went through.
    await addToCart(c, sku.skuId, 1);
    expect((await checkout(c, { discountCode: 'WELCOME10' })).status).toBe(201);
  });

  it('a payment that arrives after expiry is refunded automatically, once (INC-3)', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    const p = (await pool.query('SELECT provider_payment_id, amount_cents FROM payments WHERE order_id = $1', [o.body.data.id])).rows[0];
    await pool.query(`UPDATE orders SET payment_expires_at = now() - interval '1 minute' WHERE id = $1`, [o.body.data.id]);
    await expireUnpaidOrders();
    const ev = {
      id: `evt_late_${o.body.data.id.slice(0, 8)}`,
      type: 'payment_intent.succeeded',
      data: { id: p.provider_payment_id, amount: Number(p.amount_cents), currency: 'INR' },
    };
    await signed('sandpay', ev);
    await signed('sandpay', { ...ev, id: `${ev.id}b` });
    const refunds = await pool.query('SELECT amount_cents, reason FROM refunds WHERE order_id = $1', [o.body.data.id]);
    expect(refunds.rows).toHaveLength(1);
    expect(refunds.rows[0].reason).toMatch(/after the order had expired/);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
  });

  it('customers can cancel unpaid orders; paid orders before shipping are refunded and restocked', async () => {
    const sku = await freshSku(3);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    const cancel = await api()
      .post(`/api/v1/orders/${o.body.data.id}/cancel`)
      .set(await bearer(c))
      .send({ reason: 'Changed my mind' });
    expect(cancel.body.data.status).toBe('cancelled');
    expect(
      (
        await api()
          .post(`/api/v1/orders/${o.body.data.id}/cancel`)
          .set(await bearer(c))
          .send({ reason: 'again' })
      ).body.error.code,
    ).toBe('INVALID_TRANSITION');

    const paid = await paidOrder(c, sku.skuId, 1);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
    const r = await api()
      .post(`/api/v1/orders/${paid.id}/cancel`)
      .set(await bearer(c))
      .send({ reason: 'Ordered by mistake' });
    expect(r.body.data.refunds).toHaveLength(1);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 3, reserved: 0 });
  });
});

describe('fulfilment', () => {
  it('partial shipments, over-shipment protection and warehouse scoping', async () => {
    const sku = await freshSku(5);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 2);
    const del = await ship(order.items, 1, WH_DEL);
    expect(del.status).toBe(404); // the Delhi operator cannot ship from Bengaluru
    const first = await ship(order.items, 1);
    expect(first.status).toBe(201);
    let so = await pool.query('SELECT status FROM seller_orders WHERE id = $1', [order.items[0]!.seller_order_id]);
    expect(so.rows[0].status).toBe('partially_shipped');
    expect((await ship(order.items, 2)).body.error).toMatchObject({ code: 'OVER_SHIPMENT', details: { remaining: 1 } });
    expect((await ship(order.items, 1)).status).toBe(201);
    so = await pool.query('SELECT status FROM seller_orders WHERE id = $1', [order.items[0]!.seller_order_id]);
    expect(so.rows[0].status).toBe('shipped');
  });

  it('tracking callbacks move shipments forward; stale or replayed events are ignored', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const s = await ship(order.items);
    const p = await providerShipment(s.body.data.shipmentId);
    expect(p.status).toBe('label_created');
    expect(p.tracking_number).toMatch(/^SS\d{8}IN$/);
    const tag = s.body.data.shipmentId.slice(0, 8);
    expect((await signed('sandship', shipEvent(`sevt3_${tag}`, p.provider_shipment_id, 3, 'out_for_delivery'))).body.outcome).toBe(
      'ignored',
    ); // label_created -> out_for_delivery skips a scan: not a valid move
    expect((await signed('sandship', shipEvent(`sevt2_${tag}`, p.provider_shipment_id, 2, 'in_transit'))).body.outcome).toBe('applied');
    expect((await signed('sandship', shipEvent(`sevt4_${tag}`, p.provider_shipment_id, 4, 'delivered'))).body.outcome).toBe('applied');
    const late = await signed('sandship', shipEvent(`sevt2b_${tag}`, p.provider_shipment_id, 2, 'in_transit'));
    expect(late.body.detail).toMatch(/stale event/);
    const detail = await api()
      .get(`/api/v1/orders/${order.id}`)
      .set(await bearer(c));
    expect(detail.body.data.status).toBe('completed');
    expect(detail.body.data.shipments[0].status).toBe('delivered');
  });

  it('lost callbacks are recovered by reconciliation (INC-5)', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const s = await ship(order.items);
    const p = await providerShipment(s.body.data.shipmentId);
    await sandbox('/_sandbox/faults', { shipping_callbacks_down: true });
    try {
      for (let i = 0; i < 3; i++) await sandbox(`/ship/v1/shipments/${p.provider_shipment_id}/advance`, {});
      await new Promise((r) => setTimeout(r, 300));
      expect((await pool.query('SELECT status FROM shipments WHERE id = $1', [s.body.data.shipmentId])).rows[0].status).toBe(
        'label_created',
      );
      await pool.query(`UPDATE shipments SET updated_at = now() - interval '2 hours' WHERE id = $1`, [s.body.data.shipmentId]);
      const r = await reconcileShipments(30);
      expect(r.applied).toBeGreaterThanOrEqual(3);
      expect((await pool.query('SELECT status FROM shipments WHERE id = $1', [s.body.data.shipmentId])).rows[0].status).toBe('delivered');
    } finally {
      await sandbox('/_sandbox/faults', { shipping_callbacks_down: false });
    }
  });
});

describe('returns, refunds and reviews', () => {
  it('return → seller approves → warehouse receives and restocks → refund succeeds', async () => {
    const sku = await freshSku(3, 80_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 2);
    const early = await api()
      .post('/api/v1/account/returns')
      .set(await bearer(c))
      .send({ orderItemId: order.items[0]!.id, quantity: 1, reason: 'damaged' });
    expect(early.body.error.code).toBe('NOT_DELIVERED');
    const s = await ship(order.items);
    await deliver(s.body.data.shipmentId);
    const tooMany = await api()
      .post('/api/v1/account/returns')
      .set(await bearer(c))
      .send({ orderItemId: order.items[0]!.id, quantity: 3, reason: 'damaged' });
    expect(tooMany.body.error.code).toBe('RETURN_QUANTITY_EXCEEDED');
    const ret = await api()
      .post('/api/v1/account/returns')
      .set(await bearer(c))
      .send({ orderItemId: order.items[0]!.id, quantity: 1, reason: 'damaged', details: 'Cracked case' });
    expect(ret.status).toBe(201);
    const again = await api()
      .post('/api/v1/account/returns')
      .set(await bearer(c))
      .send({ orderItemId: order.items[0]!.id, quantity: 2, reason: 'damaged' });
    expect(again.body.error.code).toBe('RETURN_QUANTITY_EXCEEDED');

    // Another seller cannot see or decide it.
    expect(
      (
        await api()
          .post(`/api/v1/seller/returns/${ret.body.data.id}/decision`)
          .set(await bearer(URBAN))
          .send({ approve: true })
      ).status,
    ).toBe(404);
    const reject = await api()
      .post(`/api/v1/seller/returns/${ret.body.data.id}/decision`)
      .set(await bearer(TECH))
      .send({ approve: false });
    expect(reject.body.error.fields.note).toBeDefined();
    const ok = await api()
      .post(`/api/v1/seller/returns/${ret.body.data.id}/decision`)
      .set(await bearer(TECH))
      .set('If-Match', '"1"')
      .send({ approve: true, note: 'Sorry!' });
    expect(ok.body.data.status).toBe('approved');

    const before = await stock(sku.skuId);
    const recv = await api()
      .post(`/api/v1/warehouse/returns/${ret.body.data.id}/receive`)
      .set(await bearer(WH_BLR))
      .send({ restock: true });
    expect(recv.status).toBe(200);
    expect(recv.body.data.refundCents).toBe(80_000);
    expect(await stock(sku.skuId)).toEqual({ on_hand: before.on_hand + 1, reserved: 0 });
    expect(
      (
        await api()
          .post(`/api/v1/warehouse/returns/${ret.body.data.id}/receive`)
          .set(await bearer(WH_BLR))
          .send({ restock: true })
      ).body.error.code,
    ).toBe('INVALID_TRANSITION');
    await drainOutbox();
    const r = await pool.query(
      'SELECT r.status, f.status AS refund_status FROM returns r JOIN refunds f ON f.return_id = r.id WHERE r.id = $1',
      [ret.body.data.id],
    );
    expect(r.rows[0]).toEqual({ status: 'refunded', refund_status: 'succeeded' });
    const charges = await pool.query(`SELECT refunded_cents FROM payments WHERE order_id = $1`, [order.id]);
    expect(Number(charges.rows[0].refunded_cents)).toBe(80_000);
  });

  it('only delivered, own purchases can be reviewed, once', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const body = { orderItemId: order.items[0]!.id, rating: 5, title: 'Great', body: 'Works really well for me.' };
    expect(
      (
        await api()
          .post('/api/v1/account/reviews')
          .set(await bearer(c))
          .send(body)
      ).body.error.code,
    ).toBe('NOT_DELIVERED');
    const s = await ship(order.items);
    await deliver(s.body.data.shipmentId);
    expect(
      (
        await api()
          .post('/api/v1/account/reviews')
          .set(await bearer(ASHA))
          .send(body)
      ).status,
    ).toBe(404);
    expect(
      (
        await api()
          .post('/api/v1/account/reviews')
          .set(await bearer(c))
          .send({ ...body, rating: 6 })
      ).status,
    ).toBe(400);
    expect(
      (
        await api()
          .post('/api/v1/account/reviews')
          .set(await bearer(c))
          .send(body)
      ).status,
    ).toBe(201);
    expect(
      (
        await api()
          .post('/api/v1/account/reviews')
          .set(await bearer(c))
          .send(body)
      ).body.error.code,
    ).toBe('ALREADY_REVIEWED');
    const p = await pool.query('SELECT rating_avg, rating_count FROM products WHERE id = $1', [sku.productId]);
    expect(p.rows[0]).toEqual({ rating_avg: '5.00', rating_count: 1 });
  });
});

describe('order privacy', () => {
  it("customers never see each other's orders; sellers see only their part", async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    expect(
      (
        await api()
          .get(`/api/v1/orders/${order.id}`)
          .set(await bearer(ASHA))
      ).status,
    ).toBe(404);
    expect(
      (
        await api()
          .get(`/api/v1/orders/${order.id}`)
          .set(await bearer(TECH))
      ).status,
    ).toBe(404);
    const mine = await api()
      .get(`/api/v1/seller/orders/${order.sellerOrders[0]!.id}`)
      .set(await bearer(TECH));
    expect(mine.status).toBe(200);
    expect(mine.body.data.ship_city).toBe('Pune');
    expect(JSON.stringify(mine.body.data)).not.toContain('+919800000999'); // no customer phone for sellers
    expect(
      (
        await api()
          .get(`/api/v1/seller/orders/${order.sellerOrders[0]!.id}`)
          .set(await bearer(URBAN))
      ).status,
    ).toBe(404);
    const list = await api()
      .get('/api/v1/orders')
      .set(await bearer(c));
    expect(list.body.data.map((o: { id: string }) => o.id)).toContain(order.id);
  });
});
