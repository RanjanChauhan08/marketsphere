/**
 * Seller catalog management: products, variants (SKUs), prices, images, bulk feeds, stock view and
 * seller-funded discounts. Every query is scoped to the caller's own seller id (lib/ownership.ts).
 */
import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { sha256 } from '../../lib/crypto.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData, sendPage } from '../../lib/http.js';
import { emit } from '../../lib/outbox.js';
import { ownedProduct, ownedSku, sellerOf } from '../../lib/ownership.js';
import { decodeCursor, pageQuerySchema, paginate } from '../../lib/pagination.js';
import { storage } from '../../lib/providers.js';
import { assertVersion } from '../../lib/state.js';
import { cents, idParams, slug, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { bumpCatalogVersion } from '../catalog/cache.js';

export const sellerCatalogRoutes = Router();
const seller = (req: Parameters<typeof actor>[0]) => sellerOf(pool, actor(req));

// ------------------------------------------------------------------ products
sellerCatalogRoutes.get(
  '/products',
  requirePermission('catalog:manage_own'),
  validate({
    query: pageQuerySchema.extend({ status: z.enum(['draft', 'active', 'archived']).optional(), q: z.string().trim().max(80).optional() }),
  }),
  async (req, res) => {
    const { sellerId } = await seller(req);
    const q = req.valid.query as { limit: number; cursor?: string; status?: string; q?: string };
    const c = decodeCursor(q.cursor);
    const { rows } = await pool.query(
      `SELECT p.id, p.slug, p.title, p.status, p.version, p.rating_avg::float AS rating_avg, p.rating_count, p.created_at, p.created_at::text AS cursor_ts, c.name AS category_name,
              (SELECT count(*)::int FROM skus WHERE product_id = p.id) AS sku_count,
              (SELECT coalesce(sum(sl.on_hand - sl.reserved), 0)::int FROM stock_levels sl JOIN skus k ON k.id = sl.sku_id WHERE k.product_id = p.id) AS available,
              (SELECT min(price_cents)::int FROM skus WHERE product_id = p.id) AS min_price
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.seller_id = $1 AND ($2::text IS NULL OR p.status = $2) AND ($3::text IS NULL OR p.title ILIKE '%' || $3 || '%')
          AND ($4::timestamptz IS NULL OR (p.created_at, p.id) < ($4::timestamptz, $5::uuid))
        ORDER BY p.created_at DESC, p.id DESC LIMIT $6`,
      [sellerId, q.status ?? null, q.q ?? null, c?.createdAt ?? null, c?.id ?? null, q.limit + 1],
    );
    const page = paginate(rows, q.limit);
    sendPage(res, page.items, page.nextCursor);
  },
);

const skuSchema = z.object({
  skuCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,39}$/, 'Use 2–40 letters, digits or hyphens.'),
  priceCents: cents,
  compareAtCents: cents.optional(),
  weightGrams: z.coerce.number().int().min(1).max(50_000).default(500),
  attributes: z
    .record(z.string().trim().min(1).max(30), z.string().trim().min(1).max(60))
    .refine((a) => Object.keys(a).length <= 8, 'At most 8 attributes.')
    .default({}),
});

export const productSchema = z.object({
  title: z.string().trim().min(3, 'At least 3 characters.').max(140),
  slug: slug.optional(),
  brand: z.string().trim().max(60).optional(),
  description: z.string().trim().max(5000).default(''),
  categoryId: uuid,
  skus: z.array(skuSchema).min(1, 'Add at least one variant.').max(20),
});

const slugify = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'product';

sellerCatalogRoutes.post('/products', requirePermission('catalog:manage_own'), validate({ body: productSchema }), async (req, res) => {
  const a = actor(req);
  const { sellerId } = await seller(req);
  const b = req.valid.body as z.infer<typeof productSchema>;
  for (const s of b.skus)
    if (s.compareAtCents !== undefined && s.compareAtCents <= s.priceCents)
      throw new AppError(400, 'VALIDATION_ERROR', 'The "was" price must be higher than the price.', {
        fields: { compareAtCents: ['Must be higher than the price.'] },
      });
  const id = await withTransaction(async (db) => {
    const productSlug = b.slug ?? `${slugify(b.title)}-${randomUUID().slice(0, 6)}`;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO products (seller_id, category_id, title, slug, brand, description) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [sellerId, b.categoryId, b.title, productSlug, b.brand ?? null, b.description],
    );
    const productId = rows[0]!.id;
    for (const s of b.skus) {
      const k = await db.query<{ id: string }>(
        `INSERT INTO skus (product_id, seller_id, sku_code, attributes, price_cents, compare_at_cents, weight_grams) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [productId, sellerId, s.skuCode, JSON.stringify(s.attributes), s.priceCents, s.compareAtCents ?? null, s.weightGrams],
      );
      await db.query(`INSERT INTO price_changes (sku_id, new_cents, source, actor_id) VALUES ($1, $2, 'manual', $3)`, [
        k.rows[0]!.id,
        s.priceCents,
        a.actorId,
      ]);
    }
    await recordAudit(db, a, {
      action: 'product.created',
      entityType: 'product',
      entityId: productId,
      sellerId,
      after: { title: b.title },
    });
    return productId;
  });
  sendData(res, await sellerProduct(sellerId, id), 201);
});

async function sellerProduct(sellerId: string, id: string) {
  const p = await ownedProduct(pool, sellerId, id);
  const [skus, images] = await Promise.all([
    pool.query(
      `SELECT k.id, k.sku_code, k.attributes, k.price_cents::int, k.compare_at_cents::int, k.weight_grams, k.active, k.version,
              coalesce((SELECT json_agg(json_build_object('warehouseId', w.id, 'warehouseCode', w.code, 'onHand', sl.on_hand, 'reserved', sl.reserved) ORDER BY w.code)
                          FROM stock_levels sl JOIN warehouses w ON w.id = sl.warehouse_id WHERE sl.sku_id = k.id), '[]') AS stock
         FROM skus k WHERE k.product_id = $1 ORDER BY k.sku_code`,
      [id],
    ),
    pool.query(
      `SELECT pi.id, u.storage_key AS key, pi.alt_text, pi.position FROM product_images pi JOIN uploads u ON u.id = pi.upload_id WHERE pi.product_id = $1 ORDER BY pi.position`,
      [id],
    ),
  ]);
  return { ...p, skus: skus.rows, images: images.rows };
}

sellerCatalogRoutes.get('/products/:id', requirePermission('catalog:manage_own'), validate({ params: idParams }), async (req, res) => {
  const { sellerId } = await seller(req);
  sendData(res, await sellerProduct(sellerId, (req.valid.params as { id: string }).id));
});

const productPatch = z
  .object({
    title: z.string().trim().min(3).max(140).optional(),
    brand: z.string().trim().max(60).nullable().optional(),
    description: z.string().trim().max(5000).optional(),
    categoryId: uuid.optional(),
    status: z.enum(['draft', 'active', 'archived']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change.');

/** Edit a product. Optimistic concurrency with If-Match: "<version>" (412 if someone else changed it). */
sellerCatalogRoutes.patch(
  '/products/:id',
  requirePermission('catalog:manage_own'),
  validate({ params: idParams, body: productPatch }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await seller(req);
    const id = (req.valid.params as { id: string }).id;
    const b = req.valid.body as z.infer<typeof productPatch>;
    await withTransaction(async (db) => {
      const p = await ownedProduct(db, sellerId, id, true);
      assertVersion(req.header('if-match'), p.version);
      if (b.status === 'active') {
        const ok = await db.query('SELECT 1 FROM skus WHERE product_id = $1 AND active', [id]);
        if (!ok.rowCount) throw new AppError(422, 'NO_ACTIVE_VARIANTS', 'Add at least one active variant before publishing.');
      }
      await db.query(
        `UPDATE products SET title = coalesce($2, title), brand = CASE WHEN $3::boolean THEN $4 ELSE brand END, description = coalesce($5, description),
              category_id = coalesce($6, category_id), status = coalesce($7, status), version = version + 1, updated_at = now() WHERE id = $1`,
        [id, b.title ?? null, b.brand !== undefined, b.brand ?? null, b.description ?? null, b.categoryId ?? null, b.status ?? null],
      );
      await recordAudit(db, a, {
        action: 'product.updated',
        entityType: 'product',
        entityId: id,
        sellerId,
        before: { status: p.status, title: p.title },
        after: b,
      });
    });
    await bumpCatalogVersion();
    sendData(res, await sellerProduct(sellerId, id));
  },
);

sellerCatalogRoutes.post(
  '/products/:id/skus',
  requirePermission('catalog:manage_own'),
  validate({ params: idParams, body: skuSchema }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await seller(req);
    const id = (req.valid.params as { id: string }).id;
    const s = req.valid.body as z.infer<typeof skuSchema>;
    await withTransaction(async (db) => {
      await ownedProduct(db, sellerId, id, true);
      const k = await db.query<{ id: string }>(
        `INSERT INTO skus (product_id, seller_id, sku_code, attributes, price_cents, compare_at_cents, weight_grams) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [id, sellerId, s.skuCode, JSON.stringify(s.attributes), s.priceCents, s.compareAtCents ?? null, s.weightGrams],
      );
      await db.query(`INSERT INTO price_changes (sku_id, new_cents, source, actor_id) VALUES ($1, $2, 'manual', $3)`, [
        k.rows[0]!.id,
        s.priceCents,
        a.actorId,
      ]);
      await recordAudit(db, a, { action: 'sku.created', entityType: 'sku', entityId: k.rows[0]!.id, sellerId, after: s });
    });
    sendData(res, await sellerProduct(sellerId, id), 201);
  },
);

const skuPatch = z
  .object({
    priceCents: cents.optional(),
    compareAtCents: cents.nullable().optional(),
    active: z.boolean().optional(),
    weightGrams: z.coerce.number().int().min(1).max(50_000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change.');

/** Price changes are recorded in price_changes and the audit trail. Orders already placed keep their price. */
sellerCatalogRoutes.patch(
  '/skus/:id',
  requirePermission('catalog:manage_own'),
  validate({ params: idParams, body: skuPatch }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await seller(req);
    const id = (req.valid.params as { id: string }).id;
    const b = req.valid.body as z.infer<typeof skuPatch>;
    const productId = await withTransaction(async (db) => {
      const k = await ownedSku(db, sellerId, id, true);
      assertVersion(req.header('if-match'), k.version);
      const { rows } = await db.query(
        `UPDATE skus SET price_cents = coalesce($2, price_cents), compare_at_cents = CASE WHEN $3::boolean THEN $4 ELSE compare_at_cents END,
              active = coalesce($5, active), weight_grams = coalesce($6, weight_grams), version = version + 1, updated_at = now() WHERE id = $1 RETURNING price_cents`,
        [id, b.priceCents ?? null, b.compareAtCents !== undefined, b.compareAtCents ?? null, b.active ?? null, b.weightGrams ?? null],
      );
      if (b.priceCents !== undefined && b.priceCents !== Number(k.price_cents))
        await db.query(`INSERT INTO price_changes (sku_id, old_cents, new_cents, source, actor_id) VALUES ($1, $2, $3, 'manual', $4)`, [
          id,
          k.price_cents,
          b.priceCents,
          a.actorId,
        ]);
      await recordAudit(db, a, {
        action: 'sku.updated',
        entityType: 'sku',
        entityId: id,
        sellerId,
        before: { priceCents: Number(k.price_cents), active: k.active },
        after: b,
      });
      return { productId: k.product_id, price: rows[0].price_cents };
    });
    await bumpCatalogVersion();
    sendData(res, await sellerProduct(sellerId, productId.productId));
  },
);

// ------------------------------------------------------------------ uploads (images, feed files)
const SNIFF: [string, (b: Buffer) => boolean, string][] = [
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png'],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, 'jpg'],
  ['image/webp', (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP', 'webp'],
];

/** The real type comes from the bytes, not the client's header or file name; SVG/HTML/executables are refused. */
export function sniffUpload(declared: string, body: Buffer): { contentType: string; ext: string } {
  if (declared === 'text/csv') {
    if (body.length > 1_048_576) throw new AppError(413, 'FILE_TOO_LARGE', 'Feed files can be at most 1 MB.');
    if (body.includes(0)) throw new AppError(415, 'UNSUPPORTED_FILE', 'This is not a text CSV file.');
    const text = body.toString('utf8');
    if (text.includes('�')) throw new AppError(415, 'UNSUPPORTED_FILE', 'The CSV file must be UTF-8 text.');
    return { contentType: 'text/csv', ext: 'csv' };
  }
  const match = SNIFF.find(([type]) => type === declared);
  if (!match) throw new AppError(415, 'UNSUPPORTED_FILE', 'Upload a PNG, JPEG or WebP image, or a CSV feed.');
  if (!match[1](body)) throw new AppError(415, 'UNSUPPORTED_FILE', 'The file content does not match its type.');
  return { contentType: match[0], ext: match[2] };
}

sellerCatalogRoutes.post(
  '/uploads',
  requirePermission('catalog:manage_own'),
  rateLimit({ name: 'uploads', max: 30, windowSeconds: 60, key: (req) => req.auth?.userId ?? 'x' }),
  express.raw({ type: ['image/png', 'image/jpeg', 'image/webp', 'text/csv'], limit: '5mb' }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await seller(req);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0)
      throw new AppError(415, 'UNSUPPORTED_FILE', 'Upload a PNG, JPEG or WebP image, or a CSV feed.');
    const declared = (req.header('content-type') ?? '').split(';')[0]!.trim();
    const { contentType, ext } = sniffUpload(declared, body);
    const name = (req.header('x-file-name') ?? `upload.${ext}`).replace(/[^\w.\- ]/g, '_').slice(0, 200);
    const key = `${ext === 'csv' ? 'feeds' : 'img'}/${randomUUID()}.${ext}`;
    await storage.put(key, body, contentType);
    const { rows } = await pool.query(
      `INSERT INTO uploads (seller_id, uploaded_by, storage_key, content_type, size_bytes, sha256, original_name) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, storage_key, content_type, size_bytes, original_name, created_at`,
      [sellerId, a.actorId, key, contentType, body.length, sha256(body), name],
    );
    sendData(res, rows[0], 201);
  },
);

sellerCatalogRoutes.post(
  '/products/:id/images',
  requirePermission('catalog:manage_own'),
  validate({
    params: idParams,
    body: z.object({
      uploadId: uuid,
      altText: z.string().trim().min(1).max(200),
      position: z.coerce.number().int().min(0).max(9).default(0),
    }),
  }),
  async (req, res) => {
    const { sellerId } = await seller(req);
    const id = (req.valid.params as { id: string }).id;
    const b = req.valid.body as { uploadId: string; altText: string; position: number };
    await withTransaction(async (db) => {
      await ownedProduct(db, sellerId, id, true);
      const up = await db.query(`SELECT 1 FROM uploads WHERE id = $1 AND seller_id = $2 AND content_type LIKE 'image/%'`, [
        b.uploadId,
        sellerId,
      ]);
      if (!up.rowCount) throw notFound('Upload');
      await db.query(
        `INSERT INTO product_images (product_id, upload_id, alt_text, position) VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, position) DO UPDATE SET upload_id = EXCLUDED.upload_id, alt_text = EXCLUDED.alt_text`,
        [id, b.uploadId, b.altText, b.position],
      );
    });
    await bumpCatalogVersion();
    sendData(res, await sellerProduct(sellerId, id), 201);
  },
);

// ------------------------------------------------------------------ bulk feeds
sellerCatalogRoutes.post(
  '/feeds',
  requirePermission('feeds:import'),
  validate({ body: z.object({ uploadId: uuid, kind: z.enum(['price', 'catalog']) }) }),
  async (req, res) => {
    const a = actor(req);
    const { sellerId } = await seller(req);
    const b = req.valid.body as { uploadId: string; kind: 'price' | 'catalog' };
    const result = await withTransaction(async (db) => {
      const up = await db.query<{ sha256: string }>(
        `SELECT sha256 FROM uploads WHERE id = $1 AND seller_id = $2 AND content_type = 'text/csv'`,
        [b.uploadId, sellerId],
      );
      if (!up.rows[0]) throw notFound('Upload');
      // The same file imported twice is the same import (idempotent by checksum).
      const ins = await db.query(
        `INSERT INTO feed_imports (seller_id, upload_id, kind, checksum, created_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (seller_id, kind, checksum) DO NOTHING RETURNING *`,
        [sellerId, b.uploadId, b.kind, up.rows[0].sha256, a.actorId],
      );
      if (!ins.rows[0]) {
        const existing = await db.query('SELECT * FROM feed_imports WHERE seller_id = $1 AND kind = $2 AND checksum = $3', [
          sellerId,
          b.kind,
          up.rows[0].sha256,
        ]);
        return { feed: existing.rows[0], replayed: true };
      }
      await emit(db, 'feed.import', { feedImportId: ins.rows[0].id });
      return { feed: ins.rows[0], replayed: false };
    });
    sendData(res, result.feed, result.replayed ? 200 : 202);
  },
);

sellerCatalogRoutes.get('/feeds', requirePermission('feeds:import'), async (req, res) => {
  const { sellerId } = await seller(req);
  const { rows } = await pool.query(
    `SELECT f.id, f.kind, f.status, f.rows_total, f.rows_applied, f.rows_rejected, f.created_at, f.finished_at, u.original_name,
            jsonb_array_length(f.errors) AS error_count
       FROM feed_imports f LEFT JOIN uploads u ON u.id = f.upload_id WHERE f.seller_id = $1 ORDER BY f.created_at DESC LIMIT 50`,
    [sellerId],
  );
  sendData(res, rows);
});

sellerCatalogRoutes.get('/feeds/:id', requirePermission('feeds:import'), validate({ params: idParams }), async (req, res) => {
  const { sellerId } = await seller(req);
  const { rows } = await pool.query('SELECT * FROM feed_imports WHERE id = $1 AND seller_id = $2', [
    (req.valid.params as { id: string }).id,
    sellerId,
  ]);
  if (!rows[0]) throw notFound('Feed import');
  sendData(res, rows[0]);
});

// ------------------------------------------------------------------ stock (read only for sellers)
sellerCatalogRoutes.get('/inventory', requirePermission('inventory:read_own'), async (req, res) => {
  const { sellerId } = await seller(req);
  const { rows } = await pool.query(
    `SELECT k.id AS sku_id, k.sku_code, p.title, p.id AS product_id, w.code AS warehouse_code, sl.on_hand, sl.reserved, sl.on_hand - sl.reserved AS available,
            sl.low_stock_threshold, (sl.on_hand - sl.reserved <= sl.low_stock_threshold) AS low
       FROM skus k JOIN products p ON p.id = k.product_id LEFT JOIN stock_levels sl ON sl.sku_id = k.id LEFT JOIN warehouses w ON w.id = sl.warehouse_id
      WHERE k.seller_id = $1 ORDER BY p.title, k.sku_code, w.code`,
    [sellerId],
  );
  sendData(res, rows);
});

sellerCatalogRoutes.get(
  '/inventory/:id/movements',
  requirePermission('inventory:read_own'),
  validate({ params: idParams }),
  async (req, res) => {
    const { sellerId } = await seller(req);
    const id = (req.valid.params as { id: string }).id;
    await ownedSku(pool, sellerId, id);
    const { rows } = await pool.query(
      `SELECT m.id, m.kind, m.on_hand_delta, m.reserved_delta, m.reason, m.reference_type, m.created_at, w.code AS warehouse_code
       FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id WHERE m.sku_id = $1 ORDER BY m.id DESC LIMIT 200`,
      [id],
    );
    sendData(res, rows);
  },
);

// ------------------------------------------------------------------ seller-funded discounts
export const discountSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{4,20}$/, 'Use 4–20 letters or digits.'),
    description: z.string().trim().min(3).max(200),
    kind: z.enum(['percent', 'fixed', 'free_shipping']),
    value: z.coerce.number().int().min(0),
    minSubtotalCents: z.coerce.number().int().min(0).default(0),
    maxDiscountCents: z.coerce.number().int().positive().optional(),
    maxRedemptions: z.coerce.number().int().positive().optional(),
    perCustomerLimit: z.coerce.number().int().min(1).max(100).default(1),
    startsAt: z.string().datetime({ offset: true }).optional(),
    endsAt: z.string().datetime({ offset: true }).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'percent' && (v.value < 1 || v.value > 9000))
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'Percent is in basis points: 1–9000 (0.01%–90%).' });
    if (v.kind === 'fixed' && v.value < 100)
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'A fixed discount must be at least ₹1.00.' });
    if (v.startsAt && v.endsAt && v.endsAt <= v.startsAt)
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'End must be after start.' });
  });

export async function createDiscount(a: ReturnType<typeof actor>, sellerId: string | null, b: z.infer<typeof discountSchema>) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO discounts (code, description, seller_id, kind, value, min_subtotal_cents, max_discount_cents, max_redemptions, per_customer_limit, starts_at, ends_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()), $11, $12) RETURNING *`,
      [
        b.code,
        b.description,
        sellerId,
        b.kind,
        b.kind === 'free_shipping' ? 0 : b.value,
        b.minSubtotalCents,
        b.maxDiscountCents ?? null,
        b.maxRedemptions ?? null,
        b.perCustomerLimit,
        b.startsAt ?? null,
        b.endsAt ?? null,
        a.actorId,
      ],
    );
    await recordAudit(db, a, { action: 'discount.created', entityType: 'discount', entityId: rows[0].id, sellerId, after: b });
    return rows[0];
  });
}

sellerCatalogRoutes.get('/discounts', requirePermission('discounts:manage_own'), async (req, res) => {
  const { sellerId } = await seller(req);
  const { rows } = await pool.query('SELECT * FROM discounts WHERE seller_id = $1 ORDER BY created_at DESC', [sellerId]);
  sendData(res, rows);
});
sellerCatalogRoutes.post('/discounts', requirePermission('discounts:manage_own'), validate({ body: discountSchema }), async (req, res) => {
  const { sellerId } = await seller(req);
  sendData(res, await createDiscount(actor(req), sellerId, req.valid.body as z.infer<typeof discountSchema>), 201);
});
sellerCatalogRoutes.post(
  '/discounts/:id/deactivate',
  requirePermission('discounts:manage_own'),
  validate({ params: idParams }),
  async (req, res) => {
    const { sellerId } = await seller(req);
    const { rows } = await pool.query('UPDATE discounts SET active = false WHERE id = $1 AND seller_id = $2 RETURNING *', [
      (req.valid.params as { id: string }).id,
      sellerId,
    ]);
    if (!rows[0]) throw notFound('Discount');
    sendData(res, rows[0]);
  },
);
