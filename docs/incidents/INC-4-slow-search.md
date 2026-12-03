# INC-4 — Slow search on a large catalog (SEV3)

**Summary.** With a bulk catalog import (~20,000 products) search p95 rose above 100 ms uncached and individual
typo-tolerant searches took 50+ ms in the database, under load enough to trip the search p95 alert.

**Detection.** `marketsphere_search_duration_seconds{cache="miss"}` p95; `EXPLAIN ANALYZE` of the search query.

**Reproduction (drill INC-4).** Load 20,000 synthetic products with SKUs and stock, run 10 different searches cold,
the same 10 cached, then 10 filtered/sorted searches; record `EXPLAIN (ANALYZE)` of the match step.

| | before | after |
|---|---|---|
| cold p95 (10 searches, HTTP) | 117 ms | **44 ms** |
| filtered + sorted cold p95 | 84 ms | **32 ms** |
| cached p95 | 4 ms | 3 ms |
| match step plan | `Seq Scan on products` (52–56 ms) | `BitmapOr` of `products_search_idx` + `products_title_trgm_idx` (~3 ms) |

**Root cause.**
1. The search condition `search @@ tsquery OR q <% title` could use two GIN indexes, but PostgreSQL costed the
   pg_trgm word-similarity operator like a trivial comparison (default function cost 1), so a sequential scan looked
   cheaper than the trigram index.
2. The query aggregated stock for **every** SKU (`WITH st AS (SELECT sku_id, sum(…) FROM stock_levels GROUP BY sku_id)`)
   before joining the few matching ones.

**Fix.** Migration `007_search_performance.sql` sets a realistic cost on the trigram operator functions (additive,
reversible) and adds a rating index; the stock sum became a `LEFT JOIN LATERAL` per matching SKU. The Redis cache keyed
by catalog version keeps repeated searches at a few milliseconds.

**Verification.** The drill asserts the plan uses `products_title_trgm_idx` and records the numbers in
`evidence/incident-drill.json`. Full API suite passes unchanged (search behaviour identical).

**Prevention.** The drill is part of the evidence run; search latency histogram + alert (p95 > 300 ms); query review
for new search filters (`EXPLAIN ANALYZE` at 20k rows in the PR).
