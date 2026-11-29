/** Seller onboarding, catalog ownership, optimistic locking, price history, uploads and feeds. */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { ADMIN, api, ASHA, bearer, drainOutbox, freshSku, HOME, PENDING_SELLER, TECH, tokenFor, URBAN } from '../helpers.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

async function categoryId(slug: string) {
  return (await pool.query('SELECT id FROM categories WHERE slug = $1', [slug])).rows[0].id as string;
}

describe('seller onboarding', () => {
  it('a new seller applies, cannot sell until approved, then can', async () => {
    const email = `seller-${randomUUID().slice(0, 8)}@example.test`;
    const reg = await api()
      .post('/api/v1/auth/register')
      .send({ email, name: 'New Seller', password: 'Synthetic-Pass-123', accountType: 'seller' });
    expect(reg.status).toBe(201);
    const auth = { Authorization: `Bearer ${reg.body.data.accessToken}` };
    const slug = `shop-${randomUUID().slice(0, 6)}`;
    const app1 = await api()
      .post('/api/v1/seller/application')
      .set(auth)
      .send({
        legalName: 'Synthetic Shop Pvt Ltd',
        displayName: `Shop ${slug}`,
        slug,
        gstin: `29AAACS${String(Date.now()).slice(-4)}F1Z5`,
        supportEmail: 'help@example.test',
        payoutAccountLast4: '1234',
      });
    expect(app1.status).toBe(201);
    expect(app1.body.data.status).toBe('pending');
    const blocked = await api()
      .post('/api/v1/seller/products')
      .set(auth)
      .send({ title: 'Thing', categoryId: await categoryId('fashion'), skus: [{ skuCode: 'X-1', priceCents: 1000 }] });
    expect(blocked.body.error.code).toBe('SELLER_NOT_APPROVED');
    const approve = await api()
      .post(`/api/v1/admin/sellers/${app1.body.data.id}/status`)
      .set(await bearer(ADMIN))
      .send({ status: 'approved', commissionRateBps: 900 });
    expect(approve.body.data).toMatchObject({ status: 'approved', commission_rate_bps: 900 });
    const created = await api()
      .post('/api/v1/seller/products')
      .set(auth)
      .send({ title: 'Thing', categoryId: await categoryId('fashion'), skus: [{ skuCode: 'X-1', priceCents: 1000 }] });
    expect(created.status).toBe(201);
  });

  it('validates onboarding details; customers cannot apply', async () => {
    const bad = await api()
      .post('/api/v1/seller/application')
      .set(await bearer(PENDING_SELLER))
      .send({ legalName: 'x', displayName: '', slug: 'Bad Slug', gstin: '123', supportEmail: 'no', payoutAccountLast4: '12345' });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual([
      'displayName',
      'gstin',
      'legalName',
      'payoutAccountLast4',
      'slug',
      'supportEmail',
    ]);
    expect(
      (
        await api()
          .post('/api/v1/seller/application')
          .set(await bearer(ASHA))
          .send({})
      ).status,
    ).toBe(403);
  });

  it("a pending seller's products never appear in the store", async () => {
    const r = await api().get('/api/v1/catalog/products?q=notebook');
    expect(r.body.data.items.map((p: { slug: string }) => p.slug)).not.toContain('handmade-recycled-paper-notebook');
  });
});

describe('catalog ownership and editing', () => {
  it("sellers cannot read or change another seller's products or SKUs (404)", async () => {
    const sku = await freshSku(0);
    expect(
      (
        await api()
          .get(`/api/v1/seller/products/${sku.productId}`)
          .set(await bearer(URBAN))
      ).status,
    ).toBe(404);
    expect(
      (
        await api()
          .patch(`/api/v1/seller/products/${sku.productId}`)
          .set(await bearer(URBAN))
          .send({ title: 'Hijacked' })
      ).status,
    ).toBe(404);
    expect(
      (
        await api()
          .patch(`/api/v1/seller/skus/${sku.skuId}`)
          .set(await bearer(HOME))
          .send({ priceCents: 100 })
      ).status,
    ).toBe(404);
    expect(
      (
        await api()
          .get('/api/v1/seller/products')
          .set(await bearer(ASHA))
      ).status,
    ).toBe(403);
  });

  it('edits use optimistic locking (If-Match) and publishing needs an active variant', async () => {
    const sku = await freshSku(0);
    const p = await api()
      .get(`/api/v1/seller/products/${sku.productId}`)
      .set(await bearer(TECH));
    const v = p.body.data.version;
    const ok = await api()
      .patch(`/api/v1/seller/products/${sku.productId}`)
      .set(await bearer(TECH))
      .set('If-Match', `"${v}"`)
      .send({ title: 'Renamed gadget' });
    expect(ok.body.data.version).toBe(v + 1);
    const stale = await api()
      .patch(`/api/v1/seller/products/${sku.productId}`)
      .set(await bearer(TECH))
      .set('If-Match', `"${v}"`)
      .send({ title: 'Lost update' });
    expect(stale.status).toBe(412);
    expect(stale.body.error.code).toBe('VERSION_MISMATCH');
    await api()
      .patch(`/api/v1/seller/skus/${sku.skuId}`)
      .set(await bearer(TECH))
      .send({ active: false });
    const pub = await api()
      .patch(`/api/v1/seller/products/${sku.productId}`)
      .set(await bearer(TECH))
      .send({ status: 'active' });
    expect(pub.body.error.code).toBe('NO_ACTIVE_VARIANTS');
  });

  it('price changes are kept in price history and the audit trail', async () => {
    const sku = await freshSku(0, 100_000);
    const r = await api()
      .patch(`/api/v1/seller/skus/${sku.skuId}`)
      .set(await bearer(TECH))
      .send({ priceCents: 90_000, compareAtCents: 120_000 });
    expect(r.body.data.skus[0]).toMatchObject({ price_cents: 90_000, compare_at_cents: 120_000 });
    const hist = await pool.query('SELECT old_cents, new_cents FROM price_changes WHERE sku_id = $1 ORDER BY id', [sku.skuId]);
    expect(hist.rows.map((h) => [h.old_cents, h.new_cents])).toEqual([
      [null, 100_000],
      [100_000, 90_000],
    ]);
    const audit = await pool.query(`SELECT before, after FROM audit_events WHERE action = 'sku.updated' AND entity_id = $1`, [sku.skuId]);
    expect(audit.rows[0].before.priceCents).toBe(100_000);
    await expect(pool.query('DELETE FROM price_changes WHERE sku_id = $1', [sku.skuId])).rejects.toThrow(/append-only/);
  });

  it('validates products: duplicate SKU codes, bad prices, unknown category', async () => {
    const auth = await bearer(TECH);
    const cat = await categoryId('electronics');
    const dup = await api()
      .post('/api/v1/seller/products')
      .set(auth)
      .send({ title: 'Dup', categoryId: cat, skus: [{ skuCode: 'TH-PB-20K', priceCents: 1000 }] });
    expect(dup.body.error.code).toBe('SKU_CODE_TAKEN');
    const bad = await api()
      .post('/api/v1/seller/products')
      .set(auth)
      .send({ title: 'x', categoryId: cat, skus: [{ skuCode: 'a b', priceCents: 5 }] });
    expect(Object.keys(bad.body.error.fields)).toEqual(expect.arrayContaining(['title', 'skus.0.skuCode', 'skus.0.priceCents']));
    const cat404 = await api()
      .post('/api/v1/seller/products')
      .set(auth)
      .send({ title: 'Valid', categoryId: randomUUID(), skus: [{ skuCode: `Z-${Date.now()}`, priceCents: 1000 }] });
    expect(cat404.body.error.code).toBe('UNKNOWN_CATEGORY');
  });
});

describe('uploads', () => {
  it('accepts real images (sniffed from the bytes) and attaches them to products', async () => {
    const sku = await freshSku(0);
    const up = await api()
      .post('/api/v1/seller/uploads')
      .set(await bearer(TECH))
      .set('Content-Type', 'image/png')
      .set('X-File-Name', '../../evil<>.png')
      .send(PNG);
    expect(up.status).toBe(201);
    expect(up.body.data.storage_key).toMatch(/^img\/[a-f0-9-]{36}\.png$/);
    expect(up.body.data.original_name).not.toContain('<');
    const att = await api()
      .post(`/api/v1/seller/products/${sku.productId}/images`)
      .set(await bearer(TECH))
      .send({ uploadId: up.body.data.id, altText: 'Front view' });
    expect(att.body.data.images).toHaveLength(1);
    const img = await api().get(`/api/v1/media/${up.body.data.storage_key}`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects disguised files, SVG, empty and oversized uploads; others cannot use your upload', async () => {
    const auth = await bearer(TECH);
    expect(
      (await api().post('/api/v1/seller/uploads').set(auth).set('Content-Type', 'image/png').send(Buffer.from('<html>not an image</html>')))
        .body.error.code,
    ).toBe('UNSUPPORTED_FILE');
    expect(
      (await api().post('/api/v1/seller/uploads').set(auth).set('Content-Type', 'image/svg+xml').send('<svg onload="x"/>')).status,
    ).toBe(415);
    expect(
      (
        await api()
          .post('/api/v1/seller/uploads')
          .set(auth)
          .set('Content-Type', 'image/jpeg')
          .send(Buffer.alloc(6 * 1024 * 1024, 0xff))
      ).status,
    ).toBe(413);
    const up = await api().post('/api/v1/seller/uploads').set(auth).set('Content-Type', 'image/png').send(PNG);
    const urban = await api()
      .get('/api/v1/seller/products?limit=1')
      .set(await bearer(URBAN));
    const other = await api()
      .post(`/api/v1/seller/products/${urban.body.data[0].id}/images`)
      .set(await bearer(URBAN))
      .send({ uploadId: up.body.data.id, altText: 'x' });
    expect(other.status).toBe(404);
  });
});

describe('bulk price feed', () => {
  it('applies valid rows in one go, reports row errors, and the same file is imported once', async () => {
    const a = await freshSku(0, 100_000);
    const b = await freshSku(0, 200_000);
    const csv = `SKU Code,Price (INR)\n${a.code.toLowerCase()},"₹1,100.00"\n${b.code},999999\nNOPE-1,10\n`;
    const auth = await bearer(TECH);
    const up = await api().post('/api/v1/seller/uploads').set(auth).set('Content-Type', 'text/csv').send(csv);
    const feed = await api().post('/api/v1/seller/feeds').set(auth).send({ uploadId: up.body.data.id, kind: 'price' });
    expect(feed.status).toBe(202);
    const again = await api().post('/api/v1/seller/feeds').set(auth).send({ uploadId: up.body.data.id, kind: 'price' });
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(feed.body.data.id);
    await drainOutbox();
    const done = await api().get(`/api/v1/seller/feeds/${feed.body.data.id}`).set(auth);
    expect(done.body.data).toMatchObject({ status: 'completed', rows_total: 3, rows_applied: 1, rows_rejected: 2 });
    expect(done.body.data.errors.map((e: { line: number }) => e.line)).toEqual([3, 4]);
    const price = await pool.query('SELECT price_cents FROM skus WHERE id = $1', [a.skuId]);
    expect(Number(price.rows[0].price_cents)).toBe(110_000);
    expect(
      (
        await api()
          .get(`/api/v1/seller/feeds/${feed.body.data.id}`)
          .set(await bearer(URBAN))
      ).status,
    ).toBe(404);
  });
});

describe('seller dashboard', () => {
  it('summarises own work only', async () => {
    await tokenFor(TECH);
    const r = await api()
      .get('/api/v1/seller/dashboard')
      .set(await bearer(TECH));
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveProperty('to_fulfil');
    expect(Number(r.body.data.sales_30d_cents)).toBeGreaterThan(0);
  });
});
