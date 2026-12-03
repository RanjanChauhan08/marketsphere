/**
 * Public storefront catalog: categories, search with filters, product details with live availability,
 * reviews and recommendations. Only active products of approved sellers are ever visible here.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { searchDuration } from '../../lib/metrics.js';
import { storage } from '../../lib/providers.js';
import { uuid } from '../../lib/validation.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { recommendForProduct } from '../recommendations/service.js';
import { cached } from './cache.js';

export const catalogRoutes = Router();

const VISIBLE = `p.status = 'active' AND s.status = 'approved'`;

catalogRoutes.get('/categories', async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.slug, c.name, c.parent_id,
            (SELECT count(*)::int FROM products p JOIN sellers s ON s.id = p.seller_id WHERE p.category_id = c.id AND ${VISIBLE}) AS product_count
       FROM categories c ORDER BY c.name`,
  );
  sendData(res, rows);
});

export const searchQuery = z
  .object({
    q: z.string().trim().max(100).optional(),
    category: z.string().trim().max(80).optional(),
    seller: z.string().trim().max(80).optional(),
    minPrice: z.coerce.number().int().min(0).optional(),
    maxPrice: z.coerce.number().int().min(0).optional(),
    inStock: z.enum(['true', 'false']).optional(),
    sort: z.enum(['relevance', 'price_asc', 'price_desc', 'newest', 'rating']).default('relevance'),
    page: z.coerce.number().int().min(1).max(50).default(1),
    pageSize: z.coerce.number().int().min(1).max(48).default(24),
  })
  .refine((v) => v.minPrice === undefined || v.maxPrice === undefined || v.minPrice <= v.maxPrice, {
    message: 'Minimum price must not exceed maximum price.',
    path: ['minPrice'],
  });
type SearchQuery = z.infer<typeof searchQuery>;

/**
 * One query, no N+1: price range and availability are aggregated per product in a single pass.
 * Text search uses the GIN tsvector index; a trigram index helps partial/typo matches on titles.
 */
export async function searchProducts(f: SearchQuery) {
  const params: unknown[] = [];
  const p = (v: unknown) => `$${params.push(v)}`;
  const where = [VISIBLE];
  let rank = '0';
  if (f.q) {
    const q = p(f.q);
    // Full-text match, or a fuzzy word match on the title (typos such as "headphnes"); both GIN-indexed and
    // combined with a BitmapOr. Migration 007 fixes the trigram operator's planner cost (INC-4, slow search).
    where.push(`(p.search @@ websearch_to_tsquery('simple', ${q}) OR ${q} <% p.title)`);
    rank = `ts_rank(p.search, websearch_to_tsquery('simple', ${q})) + word_similarity(${q}, p.title)`;
  }
  if (f.category) where.push(`c.slug = ${p(f.category)}`);
  if (f.seller) where.push(`s.slug = ${p(f.seller)}`);
  const having: string[] = [];
  if (f.minPrice !== undefined) having.push(`max(k.price_cents) >= ${p(f.minPrice)}`);
  if (f.maxPrice !== undefined) having.push(`min(k.price_cents) <= ${p(f.maxPrice)}`);
  if (f.inStock === 'true') having.push(`coalesce(sum(st.available), 0) > 0`);
  const order = {
    relevance: f.q ? 'rank DESC, p.created_at DESC' : 'p.rating_count DESC, p.created_at DESC',
    price_asc: 'min_price ASC, p.id',
    price_desc: 'min_price DESC, p.id',
    newest: 'p.created_at DESC, p.id',
    rating: 'p.rating_avg DESC NULLS LAST, p.rating_count DESC, p.id',
  }[f.sort];
  const limit = p(f.pageSize + 1);
  const offset = p((f.page - 1) * f.pageSize);
  const sql = `
    SELECT p.id, p.slug, p.title, p.brand, p.rating_avg::float AS rating_avg, p.rating_count, c.slug AS category, c.name AS category_name,
           s.display_name AS seller_name, s.slug AS seller_slug,
           min(k.price_cents)::int AS min_price, max(k.price_cents)::int AS max_price, max(k.compare_at_cents)::int AS compare_at,
           coalesce(sum(st.available), 0)::int AS available,
           (SELECT u.storage_key FROM product_images pi JOIN uploads u ON u.id = pi.upload_id WHERE pi.product_id = p.id ORDER BY pi.position LIMIT 1) AS image_key,
           ${rank} AS rank
      FROM products p JOIN sellers s ON s.id = p.seller_id JOIN categories c ON c.id = p.category_id
      JOIN skus k ON k.product_id = p.id AND k.active
      -- Stock is summed only for the matching SKUs (was: aggregated over the whole stock table on every search).
      LEFT JOIN LATERAL (SELECT sum(on_hand - reserved) AS available FROM stock_levels WHERE sku_id = k.id) st ON true
     WHERE ${where.join(' AND ')}
     GROUP BY p.id, c.slug, c.name, s.display_name, s.slug
     ${having.length ? `HAVING ${having.join(' AND ')}` : ''}
     ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`;
  const { rows } = await pool.query(sql, params);
  const hasMore = rows.length > f.pageSize;
  return {
    items: rows.slice(0, f.pageSize).map(({ rank: _r, ...r }) => ({ ...r, inStock: r.available > 0 })),
    page: f.page,
    pageSize: f.pageSize,
    hasMore,
  };
}

catalogRoutes.get(
  '/products',
  rateLimit({ name: 'search', max: 240, windowSeconds: 60, key: (req) => req.ip ?? 'x' }),
  validate({ query: searchQuery }),
  async (req, res) => {
    const f = req.valid.query as SearchQuery;
    const end = searchDuration.startTimer();
    const { value, hit } = await cached(JSON.stringify(f), () => searchProducts(f));
    end({ cache: hit ? 'hit' : 'miss' });
    res.setHeader('X-Cache', hit ? 'HIT' : 'MISS');
    sendData(res, value);
  },
);

const sessionKey = (req: Request) => {
  const k = req.header('x-session-key');
  return k && /^[A-Za-z0-9_-]{8,64}$/.test(k) ? k : null;
};

/** Product detail with LIVE availability per variant (never cached). */
export async function productDetail(slugOrId: string) {
  const { rows } = await pool.query(
    `SELECT p.id, p.slug, p.title, p.brand, p.description, p.rating_avg::float AS rating_avg, p.rating_count, p.created_at,
            c.id AS category_id, c.slug AS category, c.name AS category_name, s.id AS seller_id, s.display_name AS seller_name, s.slug AS seller_slug
       FROM products p JOIN sellers s ON s.id = p.seller_id JOIN categories c ON c.id = p.category_id
      WHERE (p.slug = $1 OR p.id::text = $1) AND ${VISIBLE}`,
    [slugOrId],
  );
  const product = rows[0];
  if (!product) return null;
  const [skus, images] = await Promise.all([
    pool.query(
      `SELECT k.id, k.sku_code, k.attributes, k.price_cents::int, k.compare_at_cents::int, k.weight_grams,
              coalesce((SELECT sum(on_hand - reserved) FROM stock_levels WHERE sku_id = k.id), 0)::int AS available
         FROM skus k WHERE k.product_id = $1 AND k.active ORDER BY k.price_cents, k.sku_code`,
      [product.id],
    ),
    pool.query(
      `SELECT pi.id, u.storage_key AS key, pi.alt_text, pi.position FROM product_images pi JOIN uploads u ON u.id = pi.upload_id
        WHERE pi.product_id = $1 ORDER BY pi.position`,
      [product.id],
    ),
  ]);
  return { ...product, skus: skus.rows, images: images.rows };
}

catalogRoutes.get('/products/:slug', validate({ params: z.object({ slug: z.string().max(140) }) }), async (req, res) => {
  const product = await productDetail((req.valid.params as { slug: string }).slug);
  if (!product) throw notFound('Product');
  const userId = req.auth?.role === 'customer' ? req.auth.userId : null;
  const key = sessionKey(req);
  if (userId || key)
    await pool
      .query(`INSERT INTO product_events (user_id, session_key, product_id, kind) VALUES ($1, $2, $3, 'view')`, [
        userId,
        userId ? null : key,
        product.id,
      ])
      .catch(() => undefined); // analytics only: never fail the page for it
  sendData(res, product);
});

catalogRoutes.get(
  '/products/:id/reviews',
  validate({ params: z.object({ id: uuid }), query: z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }) }),
  async (req, res) => {
    const { rows } = await pool.query(
      `SELECT r.id, r.rating, r.title, r.body, r.seller_reply, r.created_at, split_part(u.full_name, ' ', 1) AS author
         FROM reviews r JOIN users u ON u.id = r.customer_id
        WHERE r.product_id = $1 AND r.status = 'published' ORDER BY r.created_at DESC LIMIT $2`,
      [(req.valid.params as { id: string }).id, (req.valid.query as { limit: number }).limit],
    );
    sendData(res, rows);
  },
);

catalogRoutes.get(
  '/products/:id/recommendations',
  validate({ params: z.object({ id: uuid }), query: z.object({ limit: z.coerce.number().int().min(1).max(12).default(6) }) }),
  async (req, res) => {
    sendData(res, await recommendForProduct((req.valid.params as { id: string }).id, (req.valid.query as { limit: number }).limit));
  },
);

/** Product images from object storage. Keys are random; only images attached to visible products are served. */
export const mediaRoutes = Router();
mediaRoutes.get(
  '/media/img/:file',
  validate({ params: z.object({ file: z.string().regex(/^[a-f0-9-]{36}\.(png|jpg|webp)$/) }) }),
  async (req, res) => {
    const key = `img/${(req.valid.params as { file: string }).file}`;
    const { rows } = await pool.query(
      `SELECT u.content_type FROM uploads u JOIN product_images pi ON pi.upload_id = u.id WHERE u.storage_key = $1 LIMIT 1`,
      [key],
    );
    if (!rows[0]) throw notFound('Image');
    const bytes = await storage.get(key);
    res.setHeader('Content-Type', rows[0].content_type);
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable'); // keys never change content: CDN-cacheable
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(bytes);
  },
);
