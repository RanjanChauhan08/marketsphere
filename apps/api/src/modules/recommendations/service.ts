/**
 * Recommendations. The FastAPI recommender (services/recommender) owns the ranking model; it is built
 * from a periodic snapshot of product events and catalog facts that this API pushes to it (derived
 * data, not a second copy of the system of record). The API only ever shows products that are still
 * visible and in stock, hydrated from PostgreSQL. If the recommender is down, a simple, explained
 * fallback (popular in the same category) is used so pages never break.
 */
import { pool } from '../../db/pool.js';
import { logger } from '../../lib/logger.js';
import { recommender } from '../../lib/providers.js';

interface Ranked {
  productId: string;
  score: number;
  reason: string;
}

async function hydrate(ranked: Ranked[], limit: number) {
  if (!ranked.length) return [];
  const { rows } = await pool.query(
    `SELECT p.id, p.slug, p.title, p.rating_avg::float AS rating_avg, p.rating_count, min(k.price_cents)::int AS min_price,
            (SELECT u.storage_key FROM product_images pi JOIN uploads u ON u.id = pi.upload_id WHERE pi.product_id = p.id ORDER BY pi.position LIMIT 1) AS image_key
       FROM products p JOIN sellers s ON s.id = p.seller_id JOIN skus k ON k.product_id = p.id AND k.active
      WHERE p.id = ANY($1) AND p.status = 'active' AND s.status = 'approved'
        AND EXISTS (SELECT 1 FROM stock_levels sl JOIN skus k2 ON k2.id = sl.sku_id WHERE k2.product_id = p.id AND sl.on_hand > sl.reserved)
      GROUP BY p.id`,
    [ranked.map((r) => r.productId)],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ranked
    .filter((r) => byId.has(r.productId))
    .slice(0, limit)
    .map((r) => ({ ...byId.get(r.productId), reason: r.reason, score: r.score }));
}

/** Fallback when the recommender is unavailable: best sellers in the product's category (or overall). */
async function popularFallback(categoryId: string | null, exclude: string[], limit: number): Promise<Ranked[]> {
  const { rows } = await pool.query<{ id: string; name: string | null; n: number }>(
    `SELECT p.id, c.name, count(e.id)::int AS n FROM products p JOIN categories c ON c.id = p.category_id
       LEFT JOIN product_events e ON e.product_id = p.id AND e.kind = 'purchase'
      WHERE ($1::uuid IS NULL OR p.category_id = $1) AND NOT (p.id = ANY($2))
      GROUP BY p.id, c.name ORDER BY n DESC, p.rating_count DESC, p.id LIMIT $3`,
    [categoryId, exclude, limit * 3],
  );
  return rows.map((r) => ({
    productId: r.id,
    score: r.n,
    reason: categoryId ? `Popular in ${r.name}` : 'Popular on MarketSphere',
  }));
}

export async function recommendForProduct(productId: string, limit: number) {
  try {
    const ranked = await recommender<Ranked[]>(`/v1/recommendations/similar/${productId}?limit=${limit * 2}`, { method: 'GET' });
    return { source: 'recommender' as const, items: await hydrate(ranked, limit) };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'recommender unavailable; using fallback');
    const { rows } = await pool.query<{ category_id: string }>('SELECT category_id FROM products WHERE id = $1', [productId]);
    const ranked = await popularFallback(rows[0]?.category_id ?? null, [productId], limit);
    return { source: 'fallback' as const, items: await hydrate(ranked, limit) };
  }
}

export async function recommendForUser(userId: string, limit: number) {
  const { rows } = await pool.query<{ product_id: string; kind: string }>(
    `SELECT product_id, kind FROM product_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [userId],
  );
  const purchased = rows.filter((r) => r.kind === 'purchase').map((r) => r.product_id);
  try {
    const ranked = await recommender<Ranked[]>('/v1/recommendations/for-user', {
      method: 'POST',
      body: { history: rows.map((r) => ({ productId: r.product_id, kind: r.kind })), exclude: purchased, limit: limit * 2 },
    });
    return { source: 'recommender' as const, items: await hydrate(ranked, limit) };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'recommender unavailable; using fallback');
    return { source: 'fallback' as const, items: await hydrate(await popularFallback(null, purchased, limit), limit) };
  }
}

/** Pushes the latest catalog facts and events (last 90 days, anonymised user keys) to the recommender. */
export async function refreshRecommenderModel() {
  const [products, events] = await Promise.all([
    pool.query(
      `SELECT p.id AS "productId", p.category_id AS "categoryId", p.seller_id AS "sellerId", (p.status = 'active' AND s.status = 'approved') AS active,
              coalesce(p.rating_avg, 0)::float AS rating
         FROM products p JOIN sellers s ON s.id = p.seller_id`,
    ),
    pool.query(
      `SELECT md5(coalesce(user_id::text, session_key)) AS "userKey", product_id AS "productId", kind, created_at AS "at"
         FROM product_events WHERE created_at > now() - interval '90 days' ORDER BY id DESC LIMIT 200000`,
    ),
  ]);
  const result = await recommender<{ products: number; events: number; version: string }>('/v1/model', {
    method: 'POST',
    body: { products: products.rows, events: events.rows },
    timeoutMs: 15_000,
  });
  return result;
}
