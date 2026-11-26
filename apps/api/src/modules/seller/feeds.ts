/**
 * Bulk feed processing (job). The Python engine parses, validates and normalises the CSV
 * deterministically; this job applies the accepted rows in ONE transaction (all or nothing) and records
 * per-row errors for the seller. Re-running the job for a completed import does nothing.
 */
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { engine, storage } from '../../lib/providers.js';
import { bumpCatalogVersion } from '../catalog/cache.js';

interface PriceRow {
  line: number;
  skuCode: string;
  action: 'update' | 'unchanged' | 'reject';
  oldPriceCents: number | null;
  newPriceCents: number | null;
  compareAtCents: number | null;
  errors: string[];
}
interface CatalogProduct {
  line: number;
  title: string;
  slug: string;
  brand: string | null;
  categorySlug: string;
  description: string;
  skus: { skuCode: string; priceCents: number; attributes: Record<string, string>; weightGrams: number }[];
}
interface CatalogResult {
  products: CatalogProduct[];
  rejected: { line: number; errors: string[] }[];
  rowsTotal: number;
}

export async function processFeedImport(feedImportId: string) {
  const claim = await pool.query(
    `UPDATE feed_imports SET status = 'processing' WHERE id = $1 AND status IN ('queued', 'processing') RETURNING *`,
    [feedImportId],
  );
  const feed = claim.rows[0];
  if (!feed) return { skipped: true };
  const up = await pool.query<{ storage_key: string }>('SELECT storage_key FROM uploads WHERE id = $1', [feed.upload_id]);
  const csv = (await storage.get(up.rows[0]!.storage_key)).toString('utf8');

  if (feed.kind === 'price') {
    const { rows: current } = await pool.query<{ sku_code: string; price_cents: string }>(
      'SELECT sku_code, price_cents FROM skus WHERE seller_id = $1',
      [feed.seller_id],
    );
    const result = await engine<{ rows: PriceRow[]; rowsTotal: number }>(
      '/v1/feeds/price',
      {
        csv,
        currentPrices: Object.fromEntries(current.map((c) => [c.sku_code, Number(c.price_cents)])),
        maxChangeRatio: 0.5,
      },
      20_000,
    );
    const updates = result.rows.filter((r) => r.action === 'update');
    const rejected = result.rows.filter((r) => r.action === 'reject');
    await withTransaction(async (db) => {
      for (const r of updates) {
        const { rows } = await db.query<{ id: string; old: string }>(
          `UPDATE skus k SET price_cents = $3, compare_at_cents = $4, version = version + 1, updated_at = now()
             FROM (SELECT id, price_cents AS old FROM skus WHERE seller_id = $1 AND sku_code = $2 FOR UPDATE) prev
            WHERE k.id = prev.id RETURNING k.id, prev.old`,
          [feed.seller_id, r.skuCode, r.newPriceCents, r.compareAtCents],
        );
        if (rows[0])
          await db.query(
            `INSERT INTO price_changes (sku_id, old_cents, new_cents, source, feed_import_id, actor_id) VALUES ($1, $2, $3, 'feed_import', $4, $5)`,
            [rows[0].id, rows[0].old, r.newPriceCents, feed.id, feed.created_by],
          );
      }
      await db.query(
        `UPDATE feed_imports SET status = 'completed', rows_total = $2, rows_applied = $3, rows_rejected = $4, errors = $5, finished_at = now() WHERE id = $1`,
        [
          feed.id,
          result.rowsTotal,
          updates.length,
          rejected.length,
          JSON.stringify(rejected.slice(0, 200).map((r) => ({ line: r.line, skuCode: r.skuCode, errors: r.errors }))),
        ],
      );
      await recordAudit(
        db,
        { actorId: feed.created_by },
        {
          action: 'feed.price_applied',
          entityType: 'feed_import',
          entityId: feed.id,
          sellerId: feed.seller_id,
          after: { applied: updates.length, rejected: rejected.length },
        },
      );
    });
    await bumpCatalogVersion();
    return { applied: updates.length, rejected: rejected.length };
  }

  const { rows: categories } = await pool.query<{ id: string; slug: string }>('SELECT id, slug FROM categories');
  const { rows: existing } = await pool.query<{ sku_code: string }>('SELECT sku_code FROM skus WHERE seller_id = $1', [feed.seller_id]);
  const result = await engine<CatalogResult>(
    '/v1/feeds/catalog',
    {
      csv,
      knownCategories: categories.map((c) => c.slug),
      existingSkuCodes: existing.map((e) => e.sku_code),
    },
    20_000,
  );
  const catId = new Map(categories.map((c) => [c.slug, c.id]));
  await withTransaction(async (db) => {
    for (const p of result.products) {
      const prod = await db.query<{ id: string }>(
        `INSERT INTO products (seller_id, category_id, title, slug, brand, description) VALUES ($1, $2, $3, $4 || '-' || substr(md5($1::text), 1, 6), $5, $6) RETURNING id`,
        [feed.seller_id, catId.get(p.categorySlug), p.title, p.slug, p.brand, p.description],
      );
      for (const s of p.skus) {
        const k = await db.query<{ id: string }>(
          `INSERT INTO skus (product_id, seller_id, sku_code, attributes, price_cents, weight_grams) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [prod.rows[0]!.id, feed.seller_id, s.skuCode, JSON.stringify(s.attributes), s.priceCents, s.weightGrams],
        );
        await db.query(
          `INSERT INTO price_changes (sku_id, new_cents, source, feed_import_id, actor_id) VALUES ($1, $2, 'feed_import', $3, $4)`,
          [k.rows[0]!.id, s.priceCents, feed.id, feed.created_by],
        );
      }
    }
    await db.query(
      `UPDATE feed_imports SET status = 'completed', rows_total = $2, rows_applied = $3, rows_rejected = $4, errors = $5, finished_at = now() WHERE id = $1`,
      [
        feed.id,
        result.rowsTotal,
        result.products.reduce((n, p) => n + p.skus.length, 0),
        result.rejected.length,
        JSON.stringify(result.rejected.slice(0, 200)),
      ],
    );
    await recordAudit(
      db,
      { actorId: feed.created_by },
      {
        action: 'feed.catalog_applied',
        entityType: 'feed_import',
        entityId: feed.id,
        sellerId: feed.seller_id,
        after: { products: result.products.length, rejected: result.rejected.length },
      },
    );
  });
  return { products: result.products.length, rejected: result.rejected.length };
}

export async function markFeedFailed(feedImportId: string, error: string) {
  await pool.query(`UPDATE feed_imports SET status = 'failed', errors = $2, finished_at = now() WHERE id = $1 AND status <> 'completed'`, [
    feedImportId,
    JSON.stringify([{ line: 0, errors: [error.slice(0, 300)] }]),
  ]);
}
