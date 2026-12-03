# Recommendation service (Assessment 06)

`services/recommender` — FastAPI + Pydantic. Item-to-item collaborative filtering over synthetic browsing and
purchase events, with **explained** recommendations and **explicit fallbacks**.

## How it works

- The API owns the events (`product_events`: view / add to cart / purchase, ~1,900 synthetic events in the seed plus
  everything real users do). Every 15 minutes (and at start-up) the API pushes a snapshot — events, product
  categories, ratings, active flags — to `POST /v1/model`. The model is built in memory in milliseconds and versioned
  by a hash of the snapshot.
- Signals are weighted (view 1, cart 3, purchase 5) and decay with age (half-life 30 days). Similarity between two
  products is a cosine over the shoppers who engaged with both, so best-sellers do not dominate every list.
- `GET /v1/recommendations/similar/{productId}` → "Customers who viewed this also bought…" with a reason per item.
- `POST /v1/recommendations/for-user` → personalised list from the user's recent history, excluding what they bought.

## Fallbacks (always explained to the shopper)

| Situation | Response | Reason shown |
|---|---|---|
| product has no co-engagement yet | top products in the same category | "Popular in Fashion" |
| user has no history (cold start) | trending overall | "Trending now (we don't know your taste yet)" |
| model not built yet | `503 MODEL_NOT_READY` from the service | API falls back to "Popular in <category>" from SQL |
| recommender down / slow (short timeout) | API falls back to SQL popularity | "Popular in <category>" |

Inactive products and products of suspended sellers are never recommended; recommendations never include the
product itself or items the user already bought.

## Evidence

`python bench.py` (`samples/bench-result.json`): 400 synthetic users / 3,552 events, model build 6 ms,
**hit-rate@10 = 0.623 vs 0.19 for a popularity-only baseline (3.3× lift)** on held-out purchases, 0.06 ms per
request, deterministic across runs. Tests (10): similarity ordering, decay, exclusions, cold start reasons, auth,
validation, `MODEL_NOT_READY`; API side: `catalog.test.ts` checks the fallback when the service is down.
