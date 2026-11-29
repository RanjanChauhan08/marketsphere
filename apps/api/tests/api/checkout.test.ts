/** Cart, pricing, discounts (incl. abuse), checkout validation and payment failure paths. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import {
  ADDRESS,
  addToCart,
  ADMIN,
  api,
  ASHA,
  bearer,
  checkout,
  DECLINED_CARD,
  freshSku,
  key,
  newCustomer,
  pay,
  sandbox,
  skuId,
  stock,
  TEST_CARD,
  URBAN,
} from '../helpers.js';

describe('cart', () => {
  it('adds, updates and removes items with live stock checks', async () => {
    const sku = await freshSku(2, 60_000);
    const c = await newCustomer();
    const r = await addToCart(c, sku.skuId, 2);
    expect(r.status).toBe(200);
    expect(r.body.data.items[0]).toMatchObject({ quantity: 2, unitPriceCents: 60_000, available: 2 });
    expect(r.body.data.quote.totalCents).toBe(120_000); // free shipping over ₹499
    const tooMany = await addToCart(c, sku.skuId, 3);
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { available: 2 } });
    expect((await addToCart(c, sku.skuId, 11)).status).toBe(400);
    const removed = await api()
      .delete(`/api/v1/cart/items/${sku.skuId}`)
      .set(await bearer(c));
    expect(removed.body.data.items).toHaveLength(0);
  });

  it('adding to the cart does not reserve stock', async () => {
    const sku = await freshSku(1);
    await addToCart(await newCustomer(), sku.skuId, 1);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 1, reserved: 0 });
  });

  it('only customers have carts', async () => {
    expect(
      (
        await api()
          .get('/api/v1/cart')
          .set(await bearer(URBAN))
      ).status,
    ).toBe(403);
    expect((await api().get('/api/v1/cart')).status).toBe(401);
  });

  it('shows the discount, or why it cannot be used', async () => {
    const sku = await freshSku(5, 30_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const small = await api()
      .get('/api/v1/cart?discountCode=WELCOME10')
      .set(await bearer(c));
    expect(small.body.data.quote.discount).toMatchObject({ applied: false });
    expect(small.body.data.quote.discount.reason).toMatch(/Spend at least ₹500.00/);
    await addToCart(c, sku.skuId, 3);
    const ok = await api()
      .get('/api/v1/cart?discountCode=WELCOME10')
      .set(await bearer(c));
    expect(ok.body.data.quote).toMatchObject({ subtotalCents: 90_000, discountCents: 9_000, totalCents: 81_000 });
    const bad = await api()
      .get('/api/v1/cart?discountCode=NOPE1234')
      .set(await bearer(c));
    expect(bad.body.data.discountError.code).toBe('DISCOUNT_INVALID');
  });
});

describe('checkout validation', () => {
  it('requires an Idempotency-Key, a valid address and a non-empty cart', async () => {
    const c = await newCustomer();
    const noKey = await api()
      .post('/api/v1/checkout')
      .set(await bearer(c))
      .send({ address: ADDRESS });
    expect(noKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const badAddr = await api()
      .post('/api/v1/checkout')
      .set(await bearer(c))
      .set('Idempotency-Key', key())
      .send({ address: { ...ADDRESS, pincode: '12' } });
    expect(badAddr.status).toBe(400);
    expect(badAddr.body.error.fields['address.pincode']).toBeDefined();
    expect((await checkout(c)).body.error.code).toBe('CART_EMPTY');
  });

  it('never trusts client prices: a stale expected total is refused with the new quote', async () => {
    const sku = await freshSku(2, 100_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const r = await checkout(c, { expectedTotalCents: 1 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PRICE_CHANGED');
    expect(r.body.error.details.quote.totalCents).toBe(100_000);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
  });

  it('refuses items that became unavailable (product archived)', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    await api()
      .patch(`/api/v1/seller/products/${sku.productId}`)
      .set(await bearer('seller.techhaven@marketsphere.test'))
      .send({ status: 'archived' });
    const r = await checkout(c);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('ITEM_UNAVAILABLE');
  });

  it('when the pricing engine is unreachable nothing is reserved or charged (503)', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const { env } = await import('../../src/config/env.js');
    const real = env.ENGINE_URL;
    env.ENGINE_URL = 'http://127.0.0.1:1';
    try {
      const r = await checkout(c);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    } finally {
      env.ENGINE_URL = real;
    }
    expect(await stock(sku.skuId)).toEqual({ on_hand: 2, reserved: 0 });
  });
});

describe('payment', () => {
  it('a declined card leaves the order pending; a retry with a good card pays it', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    const declined = await pay(c, o.body.data.id, DECLINED_CARD);
    expect(declined.body.data).toMatchObject({ status: 'failed', failureCode: 'card_declined' });
    expect(declined.body.data.order.status).toBe('pending_payment');
    const ok = await pay(c, o.body.data.id, TEST_CARD);
    expect(ok.body.data.order.status).toBe('paid');
    expect(await stock(sku.skuId)).toEqual({ on_hand: 1, reserved: 0 });
  });

  it('refuses real-looking card numbers (sandbox only) and other customers', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c);
    const real = await pay(c, o.body.data.id, { ...TEST_CARD, cardNumber: '5555555555554444' });
    expect(real.body.error.code).toBe('TEST_CARD_REQUIRED');
    const other = await pay(ASHA, o.body.data.id);
    expect(other.status).toBe(404);
  });

  it('a payment provider outage leaves the order payable later', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    await sandbox('/_sandbox/faults', { payments_down: true });
    try {
      const o = await checkout(c);
      expect(o.status).toBe(201); // order + reservation exist; intent creation deferred
      expect(o.body.data.payment).toBeNull();
      const down = await pay(c, o.body.data.id);
      expect(down.status).toBe(503);
      await sandbox('/_sandbox/faults', { payments_down: false });
      expect((await pay(c, o.body.data.id)).body.data.order.status).toBe('paid');
    } finally {
      await sandbox('/_sandbox/faults', { payments_down: false });
    }
  });
});

describe('discounts and abuse', () => {
  it('a per-customer code can only be used once per customer', async () => {
    const sku = await freshSku(10, 60_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const first = await checkout(c, { discountCode: 'welcome10' });
    expect(first.status).toBe(201);
    expect(first.body.data.discount_cents).toBe(6000);
    await addToCart(c, sku.skuId, 1);
    const again = await checkout(c, { discountCode: 'WELCOME10' });
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('DISCOUNT_ALREADY_USED');
  });

  it('a single-use code survives a burst of concurrent checkouts: exactly one wins', async () => {
    const sku = await freshSku(20, 60_000);
    const code = `ONE${Date.now().toString().slice(-8)}`;
    const d = await api()
      .post('/api/v1/admin/discounts')
      .set(await bearer(ADMIN))
      .send({ code, description: 'One use only', kind: 'percent', value: 5000, maxRedemptions: 1 });
    expect(d.status).toBe(201);
    const customers = await Promise.all(Array.from({ length: 5 }, () => newCustomer()));
    for (const c of customers) await addToCart(c, sku.skuId, 1);
    const results = await Promise.all(customers.map((c) => checkout(c, { discountCode: code })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status !== 201).every((r) => r.body.error.code === 'DISCOUNT_EXHAUSTED')).toBe(true);
    const used = await pool.query('SELECT redemptions_count FROM discounts WHERE code = $1', [code]);
    expect(used.rows[0].redemptions_count).toBe(1);
  });

  it('a seller code does not discount another seller and expired codes are refused', async () => {
    const urbanSku = await skuId('UT-JEAN-32');
    const c = await newCustomer();
    await addToCart(c, urbanSku, 1);
    const r = await checkout(c, { discountCode: 'TECH500' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('DISCOUNT_NOT_APPLICABLE');
    const code = `OLD${Date.now().toString().slice(-8)}`;
    await pool.query(
      `INSERT INTO discounts (code, description, kind, value, starts_at, ends_at) VALUES ($1, 'expired', 'fixed', 1000, now() - interval '2 days', now() - interval '1 day')`,
      [code],
    );
    expect((await checkout(c, { discountCode: code })).body.error.code).toBe('DISCOUNT_EXPIRED');
  });

  it('free shipping codes waive only the shipping fee', async () => {
    const sku = await freshSku(5, 30_000); // under ₹499 -> ₹49 shipping
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await checkout(c, { discountCode: 'FREESHIP' });
    expect(o.status).toBe(201);
    expect(o.body.data).toMatchObject({ subtotal_cents: 30000, shipping_cents: 4900, discount_cents: 4900, total_cents: 30000 });
  });
});
