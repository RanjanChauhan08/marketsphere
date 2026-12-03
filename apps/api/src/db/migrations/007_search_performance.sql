-- INC-4 (slow search). With a large catalog, searches did a sequential scan of products: PostgreSQL costs
-- the pg_trgm word-similarity operator (`<%`, used for typo-tolerant title matching) like a trivial
-- comparison, so it judged a full scan cheaper than the GIN trigram index. Each call is actually expensive
-- (it builds trigram sets), so a realistic cost lets the planner combine both GIN indexes (BitmapOr).
-- Measured on 20,000 products: 40-55 ms -> 6-9 ms for the match step (see docs/incidents/INC-4-slow-search.md).
-- Additive and reversible: ALTER FUNCTION ... COST 1 restores the default.
--
-- On managed PostgreSQL (e.g. Render) the extension's functions belong to the platform's role, so the
-- application user may not alter them. The tuning is then skipped with a notice (search stays correct;
-- the operator can apply it as the extension owner) instead of failing the deploy.
DO $$
BEGIN
  ALTER FUNCTION word_similarity_op(text, text) COST 100;
  ALTER FUNCTION word_similarity_commutator_op(text, text) COST 100;
  ALTER FUNCTION similarity_op(text, text) COST 100;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'pg_trgm cost tuning skipped: not the owner of the extension functions';
END
$$;

-- Product listings by category sorted by rating (storefront "Top rated" sort) no longer sort the whole category.
CREATE INDEX IF NOT EXISTS products_rating_idx ON products (status, rating_avg DESC NULLS LAST, rating_count DESC);
