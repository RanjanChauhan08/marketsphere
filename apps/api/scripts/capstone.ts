/**
 * Capstone demonstration against a RUNNING stack (local Docker, staging or the live demo), over HTTP only:
 *
 *   1. A seller lists a product with exactly ONE unit in stock.
 *   2. N seeded customers (customer01.., synthetic) put it in their carts and press "Place order" at the same moment.
 *      Expected: exactly one order (201); everyone else gets 409 OUT_OF_STOCK; stock shows 1 on hand / 1 reserved.
 *   3. The winner pays with a SandPay test card. The sandbox's signed `payment_intent.succeeded` webhook is
 *      then re-delivered 5 times concurrently. Expected: still one order, one successful payment, the
 *      duplicates acknowledged as "ignored".
 *   4. Support refunds the order twice at the same moment (two different keys) and once more with a
 *      repeated key. Expected: refunded total never exceeds the amount paid.
 *
 * Usage:  API_URL=http://localhost:4300 SANDBOX_URL=http://localhost:8330 SANDBOX_API_KEY=... npm run capstone
 * Needs MFA_DEV_ECHO=true on the API (operators read the one-time code from the response), as in local/staging.
 * Writes evidence/capstone-<timestamp>.json at the repository root.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed JSON from a live HTTP API */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const API = (process.env.API_URL ?? 'http://localhost:4300').replace(/\/$/, '') + '/api/v1';
const SANDBOX = (process.env.SANDBOX_URL ?? 'http://localhost:8330').replace(/\/$/, '');
const SANDBOX_KEY = process.env.SANDBOX_API_KEY ?? '';
const RACERS = Math.min(40, Number(process.env.RACERS ?? 10));
const PASSWORD = 'Password123!';
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

type Res = { status: number; body: any; headers: Headers };
async function call(
  method: string,
  p: string,
  opts: { token?: string; body?: unknown; key?: string; ifMatch?: number } = {},
): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key) headers['idempotency-key'] = opts.key;
  if (opts.ifMatch !== undefined) headers['if-match'] = `"${opts.ifMatch}"`;
  const r = await fetch(API + p, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}
function must(r: Res, ok: number[], what: string) {
  if (!ok.includes(r.status)) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body?.data;
}
async function login(email: string) {
  let d = must(await call('POST', '/auth/login', { body: { email, password: PASSWORD } }), [200], `login ${email}`);
  if (d.mfaRequired) {
    if (!d.devCode) throw new Error('Operators need MFA_DEV_ECHO=true on the API for this script.');
    d = must(await call('POST', '/auth/mfa/verify', { body: { challengeId: d.challengeId, code: d.devCode } }), [200], 'mfa');
  }
  return d.accessToken as string;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}
async function sandbox(method: string, p: string) {
  const r = await fetch(SANDBOX + p, { method, headers: { 'x-sandbox-key': SANDBOX_KEY } });
  if (!r.ok) throw new Error(`sandbox ${p}: HTTP ${r.status} ${await r.text()}`);
  return r.json() as Promise<any>;
}

const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), api: API, racers: RACERS };
const run = Date.now().toString(36).toUpperCase();

// ---------------------------------------------------------------- 1. one unit on sale
const seller = await login('seller.techhaven@marketsphere.test');
const warehouse = await login('warehouse.blr@marketsphere.test');
const support = await login('support@marketsphere.test');
const admin = await login('admin@marketsphere.test');
const categories = must(await call('GET', '/catalog/categories'), [200], 'categories');
const electronics = categories.find((c: { slug: string }) => c.slug === 'electronics') ?? categories[0];
const skuCode = `CAP-${run}`;
const product = must(
  await call('POST', '/seller/products', {
    token: seller,
    body: {
      title: `Capstone Last-Unit Console ${run}`,
      categoryId: electronics.id,
      description: 'Synthetic product for the capstone race.',
      skus: [{ skuCode, priceCents: 249_900 }],
    },
  }),
  [201],
  'create product',
);
const detail = must(await call('GET', `/seller/products/${product.id}`, { token: seller }), [200], 'product');
const skuId = detail.skus[0].id as string;
const [wh] = must(await call('GET', '/warehouse/warehouses', { token: warehouse }), [200], 'warehouses');
must(
  await call('POST', '/warehouse/stock/movements', {
    token: warehouse,
    key: `capstone-${run}`,
    body: { skuId, warehouseId: wh.id, kind: 'receive', quantity: 1, reason: `Capstone ${run}` },
  }),
  [201],
  'receive 1 unit',
);
must(
  await call('PATCH', `/seller/products/${product.id}`, { token: seller, ifMatch: detail.version, body: { status: 'active' } }),
  [200],
  'publish',
);
log(`listed ${skuCode} with 1 unit in ${wh.code}`);

// ---------------------------------------------------------------- 2. the race
// Seeded synthetic customers (customer01..40@marketsphere.test), so the script also works on the live demo.
const racers = await Promise.all(
  Array.from({ length: RACERS }, async (_, i) => {
    const email = `customer${String(i + 1).padStart(2, '0')}@marketsphere.test`;
    const token = await login(email);
    const cart = must(await call('GET', '/cart', { token }), [200], 'cart') as { items: { skuId: string }[] };
    for (const item of cart.items) must(await call('DELETE', `/cart/items/${item.skuId}`, { token }), [200, 204], 'empty cart');
    must(await call('PUT', '/cart/items', { token, body: { skuId, quantity: 1 } }), [200], 'add to cart');
    return { email, token };
  }),
);
const address = {
  name: 'Capstone Racer',
  line1: '1 Synthetic Road',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  phone: '+919800000999',
};
const t0 = Date.now();
const results = await Promise.all(
  racers.map((r) => call('POST', '/checkout', { token: r.token, key: `cap-${randomUUID()}`, body: { address } })),
);
const raceMs = Date.now() - t0;
const winners = results.map((r, i) => ({ r, i })).filter((x) => x.r.status === 201);
const losers = results.filter((r) => r.status !== 201);
const stockAfterRace = must(await call('GET', `/warehouse/stock?q=${skuCode}`, { token: warehouse }), [200], 'stock').find(
  (s: { sku_code: string }) => s.sku_code === skuCode,
);
evidence.race = {
  checkoutsSentConcurrently: RACERS,
  wallClockMs: raceMs,
  statuses: results.map((r) => r.status),
  loserErrorCodes: [...new Set(losers.map((r) => r.body?.error?.code))],
  ordersCreated: winners.length,
  stockAfter: { onHand: stockAfterRace?.on_hand, reserved: stockAfterRace?.reserved, available: stockAfterRace?.available },
  pass:
    winners.length === 1 &&
    losers.every((r) => r.status === 409 && r.body?.error?.code === 'OUT_OF_STOCK') &&
    stockAfterRace?.reserved === 1,
};
log('race:', JSON.stringify(evidence.race));
if (winners.length !== 1) throw new Error('capstone FAILED: expected exactly one winner');
const winner = racers[winners[0]!.i]!;
const order = winners[0]!.r.body.data as { id: string; number: string; total_cents: number };

// ---------------------------------------------------------------- 3. pay + duplicate webhooks
must(
  await call('POST', `/orders/${order.id}/pay`, {
    token: winner.token,
    key: `pay-${randomUUID()}`,
    body: { cardNumber: '4242424242424242', expMonth: 12, expYear: 2099, cvc: '123' },
  }),
  [200, 201],
  'pay',
);
await until('order paid', async () => {
  const o = must(await call('GET', `/orders/${order.id}`, { token: winner.token }), [200], 'order');
  return o.status === 'paid' ? o : undefined;
});
let duplicates: unknown = 'skipped (set SANDBOX_API_KEY to re-deliver the webhook)';
if (SANDBOX_KEY) {
  const paidOrder = must(await call('GET', `/orders/${order.id}`, { token: winner.token }), [200], 'order');
  const intentId = paidOrder.payment?.provider_payment_id as string;
  const ours = await until('the SandPay webhook to be sent', async () => {
    const d = (await sandbox('GET', `/_sandbox/deliveries?event_type=payment_intent.succeeded&object_id=${encodeURIComponent(intentId)}`))
      .data as {
      id: number;
      event_id: string;
      delivered: number;
    }[];
    return d.find((x) => x.delivered) ?? undefined;
  });
  await Promise.all(Array.from({ length: 5 }, () => sandbox('POST', `/_sandbox/deliveries/${ours.id}/redeliver`)));
  const row = await until('the duplicates to arrive', async () => {
    const all = must(await call('GET', '/admin/webhooks?provider=sandpay', { token: admin }), [200], 'webhooks') as {
      event_id: string;
      outcome: string;
      deliveries: number;
    }[];
    const r = all.find((h) => h.event_id === ours.event_id);
    return r && r.deliveries >= 6 ? r : undefined;
  });
  const orders = (
    must(await call('GET', '/orders', { token: winner.token }), [200], 'orders') as { id: string; created_at: string }[]
  ).filter((x) => x.created_at >= String(evidence.startedAt)); // orders created during this run (seeded customers have older ones)
  const o = must(await call('GET', `/orders/${order.id}`, { token: winner.token }), [200], 'order');
  duplicates = {
    eventId: ours.event_id,
    redeliveredConcurrently: 5,
    timesReceived: row.deliveries,
    storedOutcome: row.outcome,
    ordersCreatedForWinnerDuringRun: orders.length,
    orderStatus: o.status,
    payment: { status: o.payment?.status, amountCents: o.payment?.amount_cents, refundedCents: o.payment?.refunded_cents },
    pass: orders.length === 1 && o.payment?.status === 'succeeded' && o.payment?.amount_cents === order.total_cents,
  };
}
evidence.duplicatePaymentEvents = duplicates;
log('duplicate payment events:', JSON.stringify(duplicates));

// ---------------------------------------------------------------- 4. duplicate refunds
const full = order.total_cents;
const sameKey = `refund-${randomUUID()}`;
const refundAttempts = await Promise.all([
  call('POST', `/support/orders/${order.id}/refunds`, {
    token: support,
    key: sameKey,
    body: { amountCents: full, reason: 'Capstone: customer cancelled' },
  }),
  call('POST', `/support/orders/${order.id}/refunds`, {
    token: support,
    key: `refund-${randomUUID()}`,
    body: { amountCents: full, reason: 'Capstone: second agent clicked too' },
  }),
]);
const replay = await call('POST', `/support/orders/${order.id}/refunds`, {
  token: support,
  key: sameKey,
  body: { amountCents: full, reason: 'Capstone: customer cancelled' },
});
const settled = await until('refund settled', async () => {
  const o = must(await call('GET', `/support/orders/${order.id}`, { token: support }), [200], 'order');
  return o.payment && o.payment.refunded_cents > 0 ? o : undefined;
});
evidence.duplicateRefunds = {
  concurrentStatuses: refundAttempts.map((r) => r.status),
  concurrentErrorCodes: refundAttempts.map((r) => r.body?.error?.code ?? null),
  sameKeyReplayStatus: replay.status,
  paidCents: settled.payment.amount_cents,
  refundedCents: settled.payment.refunded_cents,
  pass: settled.payment.refunded_cents <= settled.payment.amount_cents && refundAttempts.filter((r) => r.status === 201).length === 1,
};
log('duplicate refunds:', JSON.stringify(evidence.duplicateRefunds));

evidence.finishedAt = new Date().toISOString();
evidence.pass = [evidence.race, evidence.duplicatePaymentEvents, evidence.duplicateRefunds].every(
  (x) => typeof x !== 'object' || (x as { pass?: boolean }).pass !== false,
);
const dir = path.resolve(import.meta.dirname, '../../../evidence');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, `capstone-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(evidence, null, 2));
log(evidence.pass ? 'CAPSTONE PASSED' : 'CAPSTONE FAILED', '→', path.relative(process.cwd(), file));
process.exit(evidence.pass ? 0 : 1);
