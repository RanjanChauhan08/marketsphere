# INC-2 — Search shows stock that is gone (SEV2)

**Summary.** After the warehouse wrote off damaged units, the storefront kept listing the product as *In stock*
(filter "In stock only") for up to a minute; customers added it to their cart and only learned at checkout that it
was unavailable. A second, related defect: the warehouse **write-off form sent a negative quantity**, which the API
rejects (`400`), so some write-offs silently did not happen at all.

**Detection.** Customer complaints ("in stock in search, out of stock at checkout"); the checkout
`OUT_OF_STOCK` ratio rose; the drill showed `x-cache: HIT` with an item that no longer had stock.

**Reproduction (drill INC-2).** Search (MISS), search again (HIT), write off all units, search again.
Before the fix: the third search returned the item from cache.

**Root cause.**
1. The search cache key includes a *catalog version* that every stock/price change bumps — but the bump ran
   **inside** the database transaction. A search arriving between the bump and the COMMIT read the old rows and
   cached them under the **new** version, so the stale result survived until the TTL.
2. The warehouse UI converted write-offs to negative numbers while the API expects a positive count for `damage`
   (the API applies the sign) — the request failed validation and the operator's message was easy to miss.

**Fix (hotfix `v1.0.1`, branch `hotfix/stale-search-after-commit`).**
- `db/tx.ts` gained `afterCommit(db, fn)`; stock movements and reservations now bump the catalog version **after**
  the transaction commits.
- The stock form sends positive counts for receipts and write-offs (± only for count corrections), with the rule
  stated on screen.
- Checkout always re-checks stock in the database, so a stale cache can only mislead, never oversell.

**Verification.** Drill: `before x-cache HIT, 1 item → after x-cache MISS, 0 items, visible within ~13 ms`.
Regression tests: `catalog.test.ts` (*a cached search never shows stock that has changed since*), web unit test of
the stock form, E2E warehouse journey.

**Prevention.** Cache invalidation helpers must go through `afterCommit`; the review checklist mentions it.
