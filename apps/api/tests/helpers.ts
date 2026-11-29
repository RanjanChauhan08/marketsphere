import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { hmacSha256 } from '../src/lib/crypto.js';
import { SANDBOX_PORT, SECRETS } from './env.js';

export const app = createApp();
export const api = () => request(app);
export const PASSWORD = 'Password123!';

export const ADMIN = 'admin@marketsphere.test';
export const SUPPORT = 'support@marketsphere.test';
export const WH_BLR = 'warehouse.blr@marketsphere.test';
export const WH_DEL = 'warehouse.del@marketsphere.test';
export const URBAN = 'seller.urbanthreads@marketsphere.test';
export const TECH = 'seller.techhaven@marketsphere.test';
export const HOME = 'seller.homenest@marketsphere.test';
export const PENDING_SELLER = 'seller.newbie@marketsphere.test';
export const ASHA = 'asha@marketsphere.test';
export const RAVI = 'ravi@marketsphere.test';
export const MEERA = 'meera@marketsphere.test';
export const TEST_CARD = { cardNumber: '4242424242424242', expMonth: 12, expYear: 2099, cvc: '123' };
export const DECLINED_CARD = { ...TEST_CARD, cardNumber: '4000000000000002' };

const tokens = new Map<string, string>();

/** Signs in (completing the simulated MFA step for operators) and caches the access token per file. */
export async function tokenFor(email: string, fresh = false): Promise<string> {
  const cached = tokens.get(email);
  if (cached && !fresh) return cached;
  const res = await api().post('/api/v1/auth/login').send({ email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  let data = res.body.data;
  if (data.mfaRequired) {
    const verify = await api().post('/api/v1/auth/mfa/verify').send({ challengeId: data.challengeId, code: data.devCode });
    if (verify.status !== 200) throw new Error(`mfa failed for ${email}: ${JSON.stringify(verify.body)}`);
    data = verify.body.data;
  }
  tokens.set(email, data.accessToken);
  return data.accessToken;
}

export const bearer = async (email: string) => ({ Authorization: `Bearer ${await tokenFor(email)}` });
export const key = () => `test-${randomUUID()}`;
export const ADDRESS = {
  name: 'Test Customer',
  line1: '1 Synthetic Road',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  phone: '+919800000999',
};

export async function userId(email: string) {
  return (await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email])).rows[0]!.id;
}

export async function reauth(email: string) {
  const res = await api()
    .post('/api/v1/auth/reauth')
    .set(await bearer(email))
    .send({ password: PASSWORD });
  if (res.status !== 200) throw new Error(`reauth failed: ${JSON.stringify(res.body)}`);
}

/** Makes the user's sessions "old", so sensitive actions need the password again. */
export async function expireReauth(email: string) {
  await pool.query(`UPDATE sessions SET reauth_at = now() - interval '1 hour' WHERE user_id = (SELECT id FROM users WHERE email = $1)`, [
    email,
  ]);
}

/** A brand-new synthetic customer account (registered through the API). Returns its email. */
export async function newCustomer() {
  const email = `cust-${randomUUID().slice(0, 8)}@example.test`;
  const res = await api().post('/api/v1/auth/register').send({ email, name: 'Test Shopper', password: 'Synthetic-Pass-123' });
  if (res.status !== 201) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  tokens.set(email, res.body.data.accessToken);
  return email;
}

export async function skuId(code: string) {
  return (await pool.query<{ id: string }>('SELECT id FROM skus WHERE sku_code = $1', [code])).rows[0]!.id;
}

export async function warehouseId(code: string) {
  return (await pool.query<{ id: string }>('SELECT id FROM warehouses WHERE code = $1', [code])).rows[0]!.id;
}

export async function stock(skuIdValue: string) {
  const { rows } = await pool.query<{ on_hand: number; reserved: number }>(
    'SELECT coalesce(sum(on_hand), 0)::int AS on_hand, coalesce(sum(reserved), 0)::int AS reserved FROM stock_levels WHERE sku_id = $1',
    [skuIdValue],
  );
  return rows[0]!;
}

/**
 * A fresh product of TechHaven with one SKU and `units` in BLR1, created through the seller and
 * warehouse APIs. Each test gets its own SKU, so tests never fight over shared stock.
 */
export async function freshSku(units: number, priceCents = 150_000, seller = TECH) {
  const code = `T-${randomUUID().slice(0, 8).toUpperCase()}`;
  const categories = await api().get('/api/v1/catalog/categories');
  const res = await api()
    .post('/api/v1/seller/products')
    .set(await bearer(seller))
    .send({
      title: `Test gadget ${code}`,
      categoryId: categories.body.data.find((c: { slug: string }) => c.slug === 'electronics').id,
      description: 'Synthetic test product',
      skus: [{ skuCode: code, priceCents }],
    });
  if (res.status !== 201) throw new Error(`product failed: ${JSON.stringify(res.body)}`);
  const product = res.body.data;
  const pub = await api()
    .patch(`/api/v1/seller/products/${product.id}`)
    .set(await bearer(seller))
    .send({ status: 'active' });
  if (pub.status !== 200) throw new Error(`publish failed: ${JSON.stringify(pub.body)}`);
  const sku = product.skus[0].id as string;
  if (units > 0) {
    const r = await api()
      .post('/api/v1/warehouse/stock/movements')
      .set(await bearer(WH_BLR))
      .set('Idempotency-Key', key())
      .send({ skuId: sku, warehouseId: await warehouseId('BLR1'), kind: 'receive', quantity: units, reason: 'test stock' });
    if (r.status !== 201) throw new Error(`receive failed: ${JSON.stringify(r.body)}`);
  }
  return { skuId: sku, productId: product.id as string, slug: product.slug as string, code };
}

export async function addToCart(email: string, sku: string, quantity = 1) {
  return api()
    .put('/api/v1/cart/items')
    .set(await bearer(email))
    .send({ skuId: sku, quantity });
}

export async function checkout(email: string, opts: { discountCode?: string; key?: string; expectedTotalCents?: number } = {}) {
  return api()
    .post('/api/v1/checkout')
    .set(await bearer(email))
    .set('Idempotency-Key', opts.key ?? key())
    .send({ address: ADDRESS, discountCode: opts.discountCode, expectedTotalCents: opts.expectedTotalCents });
}

export async function pay(email: string, orderId: string, card = TEST_CARD) {
  return api()
    .post(`/api/v1/orders/${orderId}/pay`)
    .set(await bearer(email))
    .set('Idempotency-Key', key())
    .send(card);
}

/** Customer buys `qty` of a SKU and pays; returns the paid order. */
export async function paidOrder(email: string, sku: string, qty = 1) {
  const c = await addToCart(email, sku, qty);
  if (c.status !== 200) throw new Error(`cart failed: ${JSON.stringify(c.body)}`);
  const o = await checkout(email);
  if (o.status !== 201) throw new Error(`checkout failed: ${JSON.stringify(o.body)}`);
  const p = await pay(email, o.body.data.id);
  if (p.status !== 200 || p.body.data.status !== 'succeeded') throw new Error(`pay failed: ${JSON.stringify(p.body)}`);
  return p.body.data.order as {
    id: string;
    number: string;
    items: { id: string; seller_order_id: string; quantity: number }[];
    sellerOrders: { id: string }[];
  };
}

/** Runs everything in the outbox now, in-process (what the worker does), and returns how many ran. */
export async function drainOutbox() {
  const { runInlineJob } = await import('../src/jobs/inline.js');
  const { queueFor } = await import('../src/jobs/queues.js');
  let total = 0;
  for (let round = 0; round < 10; round++) {
    const { rows } = await pool.query<{ id: number; type: string; payload: Record<string, unknown> }>(
      `UPDATE outbox_events SET dispatched_at = now() WHERE dispatched_at IS NULL RETURNING id, type, payload`,
    );
    if (!rows.length) break;
    for (const r of rows.sort((a, b) => a.id - b.id)) {
      await runInlineJob(queueFor(r.type), r.type === 'notify' ? 'send' : r.type, r.payload).catch(() => undefined);
      total++;
    }
  }
  return total;
}

/** A provider webhook exactly as SandPay/SandShip would sign it. */
export function signed(provider: 'sandpay' | 'sandship', event: unknown, opts: { secret?: string; ts?: number } = {}) {
  const body = JSON.stringify(event);
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const secret = opts.secret ?? (provider === 'sandpay' ? SECRETS.SANDPAY_WEBHOOK_SECRET : SECRETS.SANDSHIP_WEBHOOK_SECRET);
  return api()
    .post(`/api/v1/webhooks/${provider}`)
    .set('Content-Type', 'application/json')
    .set(`X-${provider === 'sandpay' ? 'Sandpay' : 'Sandship'}-Signature`, `t=${ts},v1=${hmacSha256(secret, `${ts}.${body}`)}`)
    .send(body);
}

/** Direct calls to the sandbox (test controls such as fault injection and advancing parcels). */
export const sandbox = (path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${SANDBOX_PORT}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sandbox-Key': SECRETS.SANDBOX_API_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => r.json());

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}
