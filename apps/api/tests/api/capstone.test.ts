/**
 * Domain challenge: two customers try to buy the last item at the same moment -- only one may reserve
 * it -- and duplicate payment events must not create duplicate orders or refunds.
 */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import {
  addToCart,
  api,
  bearer,
  checkout,
  drainOutbox,
  freshSku,
  key,
  newCustomer,
  pay,
  paidOrder,
  signed,
  stock,
  SUPPORT,
  TEST_CARD,
} from '../helpers.js';

describe('last item: concurrent checkout', () => {
  it('ten customers race for one unit: exactly one reserves it, the rest get OUT_OF_STOCK', async () => {
    const sku = await freshSku(1);
    const customers = await Promise.all(Array.from({ length: 10 }, () => newCustomer()));
    for (const c of customers) expect((await addToCart(c, sku.skuId, 1)).status).toBe(200);
    const results = await Promise.all(customers.map((c) => checkout(c)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('OUT_OF_STOCK');
    expect(await stock(sku.skuId)).toEqual({ on_hand: 1, reserved: 1 });
    const orders = await pool.query(`SELECT count(*)::int AS n FROM order_items WHERE sku_id = $1`, [sku.skuId]);
    expect(orders.rows[0].n).toBe(1); // losers left nothing behind (whole checkout rolled back)
  });

  it('the database refuses an oversold stock row even if code tried', async () => {
    const sku = await freshSku(1);
    await expect(pool.query(`UPDATE stock_levels SET reserved = on_hand + 1 WHERE sku_id = $1`, [sku.skuId])).rejects.toMatchObject({
      constraint: 'stock_not_oversold',
    });
  });

  it('a retried "Place order" with the same Idempotency-Key returns the same order and reserves once', async () => {
    const sku = await freshSku(5);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 2);
    const k = key();
    const [a, b] = await Promise.all([checkout(c, { key: k }), checkout(c, { key: k })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 5, reserved: 2 });
    const replay = await checkout(c, { key: k });
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });
});

describe('duplicate payment events', () => {
  async function pendingOrder() {
    const sku = await freshSku(3);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    expect(o.status).toBe(201);
    const p = await pool.query(`SELECT provider_payment_id, amount_cents FROM payments WHERE order_id = $1`, [o.body.data.id]);
    return {
      sku,
      customer: c,
      orderId: o.body.data.id as string,
      intentId: p.rows[0].provider_payment_id as string,
      amount: Number(p.rows[0].amount_cents),
    };
  }
  const succeeded = (eventId: string, intentId: string, amount: number) => ({
    id: eventId,
    type: 'payment_intent.succeeded',
    created: Math.floor(Date.now() / 1000),
    data: { id: intentId, status: 'succeeded', amount, currency: 'INR' },
  });

  it('the same event delivered five times at once pays the order once', async () => {
    const o = await pendingOrder();
    const ev = succeeded(`evt_dup_${o.orderId.slice(0, 8)}`, o.intentId, o.amount);
    const responses = await Promise.all(Array.from({ length: 5 }, () => signed('sandpay', ev)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const order = await pool.query(`SELECT status FROM orders WHERE id = $1`, [o.orderId]);
    expect(order.rows[0].status).toBe('paid');
    const commits = await pool.query(`SELECT count(*)::int AS n FROM stock_movements WHERE kind = 'commit' AND reference_id = $1`, [
      o.orderId,
    ]);
    expect(commits.rows[0].n).toBe(1);
    expect(await stock(o.sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
    const stored = await pool.query(`SELECT deliveries, outcome FROM webhook_events WHERE event_id = $1`, [ev.id]);
    expect(stored.rows[0]).toEqual({ deliveries: 5, outcome: 'applied' });
    const paidAudits = await pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'order.paid' AND entity_id = $1`, [
      o.orderId,
    ]);
    expect(paidAudits.rows[0].n).toBe(1);
  });

  it('different event ids for the same payment (provider re-sent) also apply once', async () => {
    const o = await pendingOrder();
    const r1 = await signed('sandpay', succeeded('evt_a_' + o.orderId.slice(0, 8), o.intentId, o.amount));
    const r2 = await signed('sandpay', succeeded('evt_b_' + o.orderId.slice(0, 8), o.intentId, o.amount));
    expect(r1.body.outcome).toBe('applied');
    expect(r2.body).toMatchObject({ outcome: 'ignored', detail: 'duplicate: payment already succeeded' });
    const n = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE id = $1 AND status = 'paid'`, [o.orderId]);
    expect(n.rows[0].n).toBe(1);
  });

  it('the confirm response and the webhook racing each other still pay once', async () => {
    const o = await pendingOrder();
    const [paid] = await Promise.all([
      pay(o.customer, o.orderId, TEST_CARD),
      signed('sandpay', succeeded('evt_race_' + o.orderId.slice(0, 8), o.intentId, o.amount)),
    ]);
    expect(paid.status).toBe(200);
    const res = await pool.query(`SELECT status FROM reservations WHERE order_id = $1`, [o.orderId]);
    expect(res.rows.map((r) => r.status)).toEqual(['committed']);
    expect(await stock(o.sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
  });

  it('rejects unsigned, tampered and stale webhooks', async () => {
    const o = await pendingOrder();
    const ev = succeeded('evt_forged_' + o.orderId.slice(0, 8), o.intentId, o.amount);
    const noSig = await api().post('/api/v1/webhooks/sandpay').set('Content-Type', 'application/json').send(JSON.stringify(ev));
    expect(noSig.status).toBe(400);
    expect((await signed('sandpay', ev, { secret: 'an-attacker-secret-that-is-long-enough-32' })).body.error.code).toBe(
      'INVALID_SIGNATURE',
    );
    expect((await signed('sandpay', ev, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(400);
    const order = await pool.query(`SELECT status FROM orders WHERE id = $1`, [o.orderId]);
    expect(order.rows[0].status).toBe('pending_payment');
  });

  it('an amount mismatch is recorded as failed and does not pay the order', async () => {
    const o = await pendingOrder();
    const r = await signed('sandpay', succeeded('evt_mis_' + o.orderId.slice(0, 8), o.intentId, o.amount - 100));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: 'failed', detail: 'PAYMENT_AMOUNT_MISMATCH' });
    expect((await pool.query(`SELECT status FROM orders WHERE id = $1`, [o.orderId])).rows[0].status).toBe('pending_payment');
  });
});

describe('duplicate refunds', () => {
  it('concurrent refund requests with the same key create one refund; duplicate refund webhooks count once', async () => {
    const sku = await freshSku(2, 100_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const k = key();
    const send = async () =>
      api()
        .post(`/api/v1/support/orders/${order.id}/refunds`)
        .set(await bearer(SUPPORT))
        .set('Idempotency-Key', k)
        .send({ amountCents: 30_000, reason: 'Goodwill gesture' });
    const results = await Promise.all([send(), send(), send()]);
    const ids = new Set(results.filter((r) => r.status < 300).map((r) => r.body.data.id));
    expect(ids.size).toBe(1);
    const refunds = await pool.query(`SELECT id FROM refunds WHERE order_id = $1`, [order.id]);
    expect(refunds.rows).toHaveLength(1);

    await drainOutbox(); // sends it to SandPay (which answers succeeded)
    const refundRow = (await pool.query(`SELECT * FROM refunds WHERE order_id = $1`, [order.id])).rows[0];
    expect(refundRow.status).toBe('succeeded');
    const ev = {
      id: `evt_ref_${refundRow.id.slice(0, 8)}`,
      type: 'refund.succeeded',
      data: { id: refundRow.provider_refund_id, amount: 30_000, status: 'succeeded', metadata: { refundId: refundRow.id } },
    };
    await Promise.all([signed('sandpay', ev), signed('sandpay', ev), signed('sandpay', { ...ev, id: `${ev.id}x` })]);
    const pay = await pool.query(`SELECT refunded_cents FROM payments WHERE order_id = $1`, [order.id]);
    expect(Number(pay.rows[0].refunded_cents)).toBe(30_000);
  });

  it('refunds can never exceed what was paid, even when requested concurrently', async () => {
    const sku = await freshSku(2, 100_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const total = Number((await pool.query(`SELECT total_cents FROM orders WHERE id = $1`, [order.id])).rows[0].total_cents);
    const send = async () =>
      api()
        .post(`/api/v1/support/orders/${order.id}/refunds`)
        .set(await bearer(SUPPORT))
        .set('Idempotency-Key', key())
        .send({ amountCents: Math.ceil(total * 0.6), reason: 'Partial refund' });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'REFUND_EXCEEDS_PAYMENT')).toBe(true);
  });
});
