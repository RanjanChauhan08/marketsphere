import type { Db } from '../../db/pool.js';
import { bumpCatalogVersion } from '../catalog/cache.js';

/** Recomputes a product's rating from its published reviews (inside the caller's transaction). */
export async function refreshRating(db: Db, productId: string) {
  await db.query(
    `UPDATE products p SET rating_avg = r.avg, rating_count = r.n
       FROM (SELECT round(avg(rating)::numeric, 2) AS avg, count(*)::int AS n FROM reviews WHERE product_id = $1 AND status = 'published') r
      WHERE p.id = $1`,
    [productId],
  );
  await bumpCatalogVersion();
}
