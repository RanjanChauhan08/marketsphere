/**
 * Incident drills (Assessment 15). Each drill injects the failure for real against the running services
 * (PostgreSQL, Redis, pricing engine, SandPay/SandShip sandbox), shows how it is DETECTED, applies the
 * CONTAINMENT/FIX that the post-mortem describes, and VERIFIES the outcome. Timings and numbers are written
 * to evidence/incident-drill.json for the post-mortems in docs/incidents/.
 *
 *   INC-1 overselling            INC-2 stale stock in search     INC-3 payment/order mismatch
 *   INC-4 slow search            INC-5 failed shipping callback  INC-6 duplicate refund
 *
 * Run: npm run incident-drill   (uses the test database and starts the Python services, like the tests)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { reconcileShipments } from '../../src/modules/fulfilment/service.js';
import { expireUnpaidOrders } from '../../src/modules/orders/service.js';
import {
  addToCart,
  ADMIN,
  api,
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
  SUPPORT,
  WH_BLR,
} from '../helpers.js';

const evidence: Record<string, unknown> = { ranAt: new Date().toISOString() };
const ms = (t: number) => Math.round(performance.now() - t);
const ops = async () =>
  (
    await api()
      .get('/api/v1/admin/operations')
      .set(await bearer(ADMIN))
  ).body.data as Record<string, number>;

afterAll(() => {
  const dir = path.resolve(import.meta.dirname, '../../../../evidence');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'incident-drill.json'), JSON.stringify(evidence, null, 2));
});

describe('incident drills', () => {
  it('INC-1 overselling: 25 shoppers, 3 units', async () => {
    const sku = await freshSku(3);
    const shoppers = await Promise.all(Array.from({ length: 25 }, () => newCustomer()));
    for (const s of shoppers) await addToCart(s, sku.skuId, 1);
    const t = performance.now();
    const res = await Promise.all(shoppers.map((s) => checkout(s)));
    const took = ms(t);
    const won = res.filter((r) => r.status === 201).length;
    let constraint = 'not triggered';
    try {
      await pool.query('UPDATE stock_levels SET reserved = on_hand + 1 WHERE sku_id = $1', [sku.skuId]);
    } catch (e) {
      constraint = (e as { constraint?: string }).constraint ?? 'error';
    }
    const o = await ops();
    evidence.inc1_overselling = {
      inject: '25 concurrent checkouts for a SKU with 3 units',
      detect: { oversoldRowsMetric: o.oversold_rows, alert: 'oversold_rows > 0 or stock_not_oversold violations in logs' },
      result: {
        ordersCreated: won,
        outOfStock: res.filter((r) => r.body?.error?.code === 'OUT_OF_STOCK').length,
        stock: await stock(sku.skuId),
        wallClockMs: took,
      },
      backstop: { manualOversellRejectedBy: constraint },
    };
    expect(won).toBe(3);
    expect(o.oversold_rows).toBe(0);
    expect(constraint).toBe('stock_not_oversold');
  });

  it('INC-2 stale stock: cached search vs a stock change', async () => {
    const sku = await freshSku(2);
    const url = `/api/v1/catalog/products?q=${encodeURIComponent(sku.code)}&inStock=true`;
    await api().get(url);
    const hit = await api().get(url);
    const t = performance.now();
    await api()
      .post('/api/v1/warehouse/stock/movements')
      .set(await bearer(WH_BLR))
      .set('Idempotency-Key', key())
      .send({
        skuId: sku.skuId,
        warehouseId: (await pool.query(`SELECT id FROM warehouses WHERE code = 'BLR1'`)).rows[0].id,
        kind: 'damage',
        quantity: 2,
        reason: 'Drill: water damage',
      });
    const after = await api().get(url);
    evidence.inc2_stale_stock = {
      inject: 'search result cached (x-cache HIT), then all units written off',
      before: { xCache: hit.headers['x-cache'], items: hit.body.data.items.length },
      after: { xCache: after.headers['x-cache'], items: after.body.data.items.length, visibleWithinMs: ms(t) },
      fix: 'cache key includes a catalog version bumped on every stock/price change; checkout re-checks stock anyway',
    };
    expect(hit.headers['x-cache']).toBe('HIT');
    expect(after.headers['x-cache']).toBe('MISS');
    expect(after.body.data.items).toHaveLength(0);
  });

  it('INC-3 payment/order mismatch: charge succeeded, webhook lost', async () => {
    const sku = await freshSku(1, 50_000);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = (await checkout(c)).body.data;
    await sandbox('/_sandbox/faults', { webhooks_drop: true });
    try {
      await api()
        .post(`/api/v1/orders/${o.id}/pay`)
        .set(await bearer(c))
        .set('Idempotency-Key', key())
        .send({ cardNumber: '4000000000000259', expMonth: 12, expYear: 2099, cvc: '123' });
      await new Promise((r) => setTimeout(r, 1600));
    } finally {
      await sandbox('/_sandbox/faults', { webhooks_drop: false });
    }
    const mismatch = (
      await pool.query(`SELECT o.status, p.status AS payment FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = $1`, [o.id])
    ).rows[0];
    await pool.query(`UPDATE orders SET payment_expires_at = now() - interval '1 minute' WHERE id = $1`, [o.id]);
    const t = performance.now();
    await expireUnpaidOrders();
    const fixed = (
      await pool.query(`SELECT o.status, p.status AS payment FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = $1`, [o.id])
    ).rows[0];
    evidence.inc3_payment_mismatch = {
      inject: 'async card + SandPay webhooks dropped; payment window then ends',
      detect: { orderBefore: mismatch, metric: 'pending_payment_orders and payments in processing > 2 min' },
      fix: 'expiry job asks SandPay for the intent status before cancelling (reconcilePendingPayments)',
      after: { ...fixed, reconciledInMs: ms(t), stock: await stock(sku.skuId) },
    };
    expect(mismatch.status).toBe('pending_payment');
    expect(fixed).toEqual({ status: 'paid', payment: 'succeeded' });
  });

  it('INC-4 slow search: 20,000-product catalog, cold vs cached latency, index use', async () => {
    // Load: 20k synthetic active products (one SKU and stock row each) on top of the seed.
    await pool.query(`
      WITH s AS (SELECT id FROM sellers WHERE slug = 'urban-threads'), c AS (SELECT id FROM categories WHERE slug = 'fashion'),
           w AS (SELECT ARRAY['Cotton','Linen','Denim','Wool','Silk','Canvas','Leather','Bamboo','Organic','Classic','Slim','Relaxed'] a,
                        ARRAY['Shirt','Jacket','Kurta','Scarf','Trousers','Hoodie','Socks','Dress','Shorts','Cap'] b,
                        ARRAY['Black','White','Navy','Olive','Rust','Grey','Teal','Mustard'] col)
      INSERT INTO products (seller_id, category_id, title, slug, brand, description, status)
      SELECT (SELECT id FROM s), (SELECT id FROM c), w.a[1 + g % 12] || ' ' || w.b[1 + (g / 12) % 10] || ' ' || w.col[1 + (g / 120) % 8] || ' ' || g,
             'perf-' || g, 'PerfBrand', 'Synthetic load-test product ' || g, 'active'
        FROM generate_series(1, 20000) g, w`);
    await pool.query(`INSERT INTO skus (product_id, seller_id, sku_code, price_cents)
                      SELECT id, seller_id, 'PERF-' || split_part(slug, '-', 2), 50000 + (random() * 200000)::int FROM products WHERE slug LIKE 'perf-%'`);
    await pool.query(`INSERT INTO stock_levels (sku_id, warehouse_id, on_hand, reserved)
                      SELECT k.id, (SELECT id FROM warehouses WHERE code = 'BLR1'), 5, 0 FROM skus k WHERE sku_code LIKE 'PERF-%'`);
    await pool.query('ANALYZE products; ANALYZE skus; ANALYZE stock_levels');
    try {
      const qs = [
        'linen shirt',
        'denim jacket',
        'wool scarf',
        'silk dress',
        'canvas cap',
        'olive hoodie',
        'leathr jacket',
        'bamboo socks',
        'navy kurta',
        'relaxed shorts',
      ];
      const time = async (suffix: string) => {
        const out: number[] = [];
        for (const q of qs) {
          const t = performance.now();
          const r = await api().get(`/api/v1/catalog/products?q=${encodeURIComponent(q)}${suffix}`);
          expect(r.status).toBe(200);
          out.push(performance.now() - t);
        }
        return out.sort((a, b) => a - b);
      };
      const cold = await time('&sort=relevance');
      const warm = await time('&sort=relevance');
      const filtered = await time('&sort=price_asc&inStock=true');
      const plan = (
        await pool.query(
          `EXPLAIN (ANALYZE, COSTS OFF) SELECT id FROM products WHERE search @@ websearch_to_tsquery('simple', 'linen shirt') OR 'linen shirt' <% title`,
        )
      ).rows
        .map((r) => r['QUERY PLAN'] as string)
        .join('\n');
      const p95 = (a: number[]) => Math.round(a[Math.min(a.length - 1, Math.floor(a.length * 0.95))]!);
      evidence.inc4_slow_search = {
        inject: '20,000 extra products; 10 different searches with a cold cache, the same 10 again, then 10 filtered/sorted ones',
        catalogSize: (await pool.query(`SELECT count(*)::int AS n FROM products WHERE status = 'active'`)).rows[0].n,
        coldP95Ms: p95(cold),
        cachedP95Ms: p95(warm),
        filteredColdP95Ms: p95(filtered),
        usesIndexes: /Bitmap Index Scan on products_(search|title_trgm)_idx/.test(plan),
        plan: plan.split('\n').slice(0, 10),
        baselineBeforeFix: { coldP95Ms: 117, filteredColdP95Ms: 84, matchStep: 'Seq Scan on products, 52-56 ms' },
        fix: 'migration 007: realistic planner cost for the pg_trgm operator (GIN BitmapOr instead of a seq scan); stock summed only for matching SKUs (LATERAL); Redis cache keyed by catalog version; slow-search histogram + alert',
      };
      expect(p95(warm)).toBeLessThan(p95(cold) + 5);
      expect(/Bitmap Index Scan on products_title_trgm_idx/.test(plan)).toBe(true);
    } finally {
      await pool.query(`DELETE FROM stock_levels WHERE sku_id IN (SELECT id FROM skus WHERE sku_code LIKE 'PERF-%')`);
      await pool.query(`DELETE FROM skus WHERE sku_code LIKE 'PERF-%'`);
      await pool.query(`DELETE FROM products WHERE slug LIKE 'perf-%'`);
    }
  });

  it('INC-5 failed shipping callback: carrier moves the parcel, callbacks are down', async () => {
    const sku = await freshSku(1);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const s = await api()
      .post('/api/v1/warehouse/shipments')
      .set(await bearer(WH_BLR))
      .set('Idempotency-Key', key())
      .send({ sellerOrderId: order.items[0]!.seller_order_id, items: [{ orderItemId: order.items[0]!.id, quantity: 1 }] });
    await drainOutbox();
    const shipmentId = s.body.data.shipmentId as string;
    const prov = (await pool.query('SELECT provider_shipment_id FROM shipments WHERE id = $1', [shipmentId])).rows[0].provider_shipment_id;
    await sandbox('/_sandbox/faults', { shipping_callbacks_down: true });
    try {
      for (let i = 0; i < 3; i++) await sandbox(`/ship/v1/shipments/${prov}/advance`, {});
      await new Promise((r) => setTimeout(r, 300));
      const stuck = (await pool.query('SELECT status FROM shipments WHERE id = $1', [shipmentId])).rows[0].status;
      await pool.query(`UPDATE shipments SET updated_at = now() - interval '2 hours' WHERE id = $1`, [shipmentId]);
      const detected = (await ops()).stale_shipments;
      const t = performance.now();
      const r = await reconcileShipments(30);
      const now = (await pool.query('SELECT status FROM shipments WHERE id = $1', [shipmentId])).rows[0].status;
      evidence.inc5_shipping_callback = {
        inject: 'SandShip callbacks down while the parcel is delivered',
        detect: { ourStatus: stuck, staleShipmentsMetric: detected },
        fix: 'reconcile-shipments job polls SandShip for shipments with no update for 1 h (every 10 min)',
        after: { status: now, eventsApplied: r.applied, reconciledInMs: ms(t) },
      };
      expect(stuck).toBe('label_created');
      expect(detected).toBeGreaterThanOrEqual(1);
      expect(now).toBe('delivered');
    } finally {
      await sandbox('/_sandbox/faults', { shipping_callbacks_down: false });
    }
  });

  it('INC-6 duplicate refund: double click, two agents, duplicate webhook', async () => {
    const sku = await freshSku(1, 100_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const k = key();
    const send = async (idem: string, amount: number) =>
      api()
        .post(`/api/v1/support/orders/${order.id}/refunds`)
        .set(await bearer(SUPPORT))
        .set('Idempotency-Key', idem)
        .send({ amountCents: amount, reason: 'Drill: duplicate refund' });
    const [a, b, other] = await Promise.all([send(k, 100_000), send(k, 100_000), send(key(), 100_000)]);
    await drainOutbox();
    const refund = (
      await pool.query(`SELECT id, provider_refund_id, amount_cents::int FROM refunds WHERE order_id = $1 AND status = 'succeeded'`, [
        order.id,
      ])
    ).rows;
    const ev = {
      id: `evt_drill_${refund[0]?.id.slice(0, 8)}`,
      type: 'refund.succeeded',
      data: { id: refund[0]?.provider_refund_id, status: 'succeeded', amount: 100_000 },
    };
    const hooks = await Promise.all([signed('sandpay', ev), signed('sandpay', ev), signed('sandpay', ev)]);
    const pay = (await pool.query(`SELECT amount_cents::int, refunded_cents::int FROM payments WHERE order_id = $1`, [order.id])).rows[0];
    evidence.inc6_duplicate_refund = {
      inject: 'same refund clicked twice (same key) + a second agent (new key) at the same moment, then 3 copies of the refund webhook',
      sameKeyTwice: [a, b].map((r) => ({
        status: r.status,
        code: r.body?.error?.code ?? null,
        replayed: r.headers['idempotent-replayed'] === 'true',
      })),
      secondAgent: { status: other.status, code: other.body?.error?.code ?? null },
      created: [a, b, other].filter((r) => r.status === 201).length,
      refundsSucceeded: refund.length,
      webhookStatuses: hooks.map((h) => h.status),
      payment: pay,
      fix: 'Idempotency-Key per refund, payment row lock + outstanding check, CHECK payments_refund_cap, unique (provider, event_id)',
    };
    expect([a, b, other].filter((r) => r.status === 201)).toHaveLength(1);
    expect(refund).toHaveLength(1);
    expect(pay.refunded_cents).toBe(pay.amount_cents);
  });
});
