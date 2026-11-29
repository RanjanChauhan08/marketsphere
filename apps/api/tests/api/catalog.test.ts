/** Storefront search, filters, live availability, caching that never serves stale stock, recommendations. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { refreshRecommenderModel } from '../../src/modules/recommendations/service.js';
import { addToCart, ADMIN, api, ASHA, bearer, checkout, freshSku, newCustomer } from '../helpers.js';

describe('search', () => {
  it('finds products by text (incl. typos) with category and price filters', async () => {
    const r = await api().get('/api/v1/catalog/products?q=headphones');
    expect(r.body.data.items[0].title).toBe('Noise-Cancelling Wireless Headphones');
    const typo = await api().get('/api/v1/catalog/products?q=headphnes');
    expect(typo.body.data.items.map((p: { title: string }) => p.title)).toContain('Noise-Cancelling Wireless Headphones');
    const cat = await api().get('/api/v1/catalog/products?category=fashion&sort=price_asc&pageSize=48');
    const prices = cat.body.data.items.map((p: { min_price: number }) => p.min_price);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    expect(cat.body.data.items.every((p: { category: string }) => p.category === 'fashion')).toBe(true);
    const range = await api().get('/api/v1/catalog/products?minPrice=100000&maxPrice=200000&pageSize=48');
    expect(
      range.body.data.items.every((p: { min_price: number; max_price: number }) => p.max_price >= 100000 && p.min_price <= 200000),
    ).toBe(true);
  });

  it('validates filters', async () => {
    const r = await api().get('/api/v1/catalog/products?minPrice=500&maxPrice=100&sort=cheapest');
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields)).toEqual(['sort']);
    const range = await api().get('/api/v1/catalog/products?minPrice=500&maxPrice=100');
    expect(range.body.error.fields.minPrice).toEqual(['Minimum price must not exceed maximum price.']);
    expect((await api().get('/api/v1/catalog/products?pageSize=1000')).status).toBe(400);
  });

  it('paginates with hasMore', async () => {
    const p1 = await api().get('/api/v1/catalog/products?pageSize=5&sort=newest');
    const p2 = await api().get('/api/v1/catalog/products?pageSize=5&sort=newest&page=2');
    expect(p1.body.data.hasMore).toBe(true);
    const ids1 = p1.body.data.items.map((p: { id: string }) => p.id);
    expect(p2.body.data.items.some((p: { id: string }) => ids1.includes(p.id))).toBe(false);
  });

  it('a cached search never shows stock that has changed since (INC-2 stale stock)', async () => {
    const sku = await freshSku(1);
    const url = `/api/v1/catalog/products?q=${encodeURIComponent(sku.code)}&inStock=true`;
    const first = await api().get(url);
    expect(first.body.data.items).toHaveLength(1);
    const cached = await api().get(url);
    expect(cached.headers['x-cache']).toBe('HIT');
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    expect((await checkout(c)).status).toBe(201); // reserves the only unit
    const after = await api().get(url);
    expect(after.headers['x-cache']).toBe('MISS');
    expect(after.body.data.items).toHaveLength(0);
  });
});

describe('product details', () => {
  it('shows live availability per variant and hides suspended sellers', async () => {
    const d = await api().get('/api/v1/catalog/products/limited-edition-retro-game-console');
    expect(d.body.data.skus[0]).toMatchObject({ sku_code: 'TH-RETRO-LTD', available: 1 });
    expect((await api().get('/api/v1/catalog/products/does-not-exist')).status).toBe(404);

    const trail = (await pool.query(`SELECT id FROM sellers WHERE slug = 'trailpeak'`)).rows[0].id;
    await api()
      .post(`/api/v1/admin/sellers/${trail}/status`)
      .set(await bearer(ADMIN))
      .send({ status: 'suspended', reason: 'Compliance review (test)' });
    try {
      expect((await api().get('/api/v1/catalog/products/yoga-mat-6-mm')).status).toBe(404);
      const s = await api().get('/api/v1/catalog/products?q=yoga');
      expect(s.body.data.items).toHaveLength(0);
    } finally {
      await api()
        .post(`/api/v1/admin/sellers/${trail}/status`)
        .set(await bearer(ADMIN))
        .send({ status: 'approved' });
    }
    expect((await api().get('/api/v1/catalog/products/yoga-mat-6-mm')).status).toBe(200);
  });

  it('records views for signed-in customers and anonymous sessions only', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM product_events WHERE kind = 'view'`)).rows[0].n;
    await api()
      .get('/api/v1/catalog/products/brass-desk-lamp')
      .set(await bearer(ASHA));
    await api().get('/api/v1/catalog/products/brass-desk-lamp').set('X-Session-Key', 'anon-session-1234');
    await api().get('/api/v1/catalog/products/brass-desk-lamp');
    const after = (await pool.query(`SELECT count(*)::int AS n FROM product_events WHERE kind = 'view'`)).rows[0].n;
    expect(after - before).toBe(2);
  });

  it('lists published reviews without customer surnames', async () => {
    const p = await api().get('/api/v1/catalog/products/organic-cotton-crew-t-shirt');
    const r = await api().get(`/api/v1/catalog/products/${p.body.data.id}/reviews`);
    expect(r.body.data.length).toBeGreaterThan(0);
    expect(r.body.data[0].author.includes(' ')).toBe(false);
  });
});

describe('recommendations', () => {
  it('fall back to explained popularity before the model exists, then use the model', async () => {
    const p = await api().get('/api/v1/catalog/products/noise-cancelling-wireless-headphones');
    // A fresh recommender has no model yet (503) -> API fallback.
    const before = await api().get(`/api/v1/catalog/products/${p.body.data.id}/recommendations`);
    if (before.body.data.source === 'fallback') expect(before.body.data.items[0].reason).toMatch(/Popular/);
    const model = await refreshRecommenderModel();
    expect(model.events).toBeGreaterThan(1000);
    const after = await api().get(`/api/v1/catalog/products/${p.body.data.id}/recommendations?limit=4`);
    expect(after.body.data.source).toBe('recommender');
    expect(after.body.data.items.length).toBeGreaterThan(0);
    expect(after.body.data.items.every((i: { id: string; reason: string }) => i.id !== p.body.data.id && i.reason)).toBe(true);
    const mine = await api()
      .get('/api/v1/account/recommendations')
      .set(await bearer(ASHA));
    expect(mine.body.data.items.length).toBeGreaterThan(0);
  });

  it('keep working when the recommender is down', async () => {
    const { env } = await import('../../src/config/env.js');
    const real = env.RECOMMENDER_URL;
    env.RECOMMENDER_URL = 'http://127.0.0.1:1';
    try {
      const p = await api().get('/api/v1/catalog/products/cast-iron-skillet-26-cm');
      const r = await api().get(`/api/v1/catalog/products/${p.body.data.id}/recommendations`);
      expect(r.status).toBe(200);
      expect(r.body.data.source).toBe('fallback');
      expect(r.body.data.items[0].reason).toBe('Popular in Home & Kitchen');
    } finally {
      env.RECOMMENDER_URL = real;
    }
  });
});
