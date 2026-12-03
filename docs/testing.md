# Testing (Assessment 12)

Real dependencies, not mocks: API tests run against PostgreSQL and Redis and start the **real** pricing engine,
recommender and provider sandbox (`tests/global-setup.ts`), and the API listens on a port so the sandbox can deliver
signed webhooks to it. Only the web unit tests mock `fetch`.

| Suite | Tool | Where | Result (last run, `evidence/test-runs/`) |
|---|---|---|---|
| API integration + unit | Vitest + Supertest | `apps/api/tests` (11 files) | **106 passed**, line coverage 87 %, branches 82 % |
| Incident drills | Vitest | `apps/api/tests/drills` | **6 passed** → `evidence/incident-drill.json` |
| Web unit / component / route handlers / middleware | Vitest + React Testing Library | `apps/web/tests` | **34 passed** |
| End-to-end | Playwright (Chrome desktop + Pixel 7) | `apps/web/tests/e2e` | **9 passed** (+ evidence screenshots) |
| Pricing & feed engine | pytest + HTTPX | `services/engine/tests` | **34 passed**, coverage 86 % |
| Recommender | pytest + HTTPX | `services/recommender/tests` | **10 passed**, coverage 95 % |
| Provider sandbox | pytest + HTTPX | `services/sandbox/tests` | **11 passed**, coverage 91 % |

## Required scenarios → tests

| Scenario (brief) | Tests |
|---|---|
| **Overselling** | `capstone.test.ts` *ten customers race for one unit* (1×201, 9×409, ledger consistent), *the database refuses an oversold row*; drill INC-1 (25 vs 3 units); E2E *capstone* (two browsers) |
| **Abandoned carts** | `admin.test.ts` *abandoned carts get one reminder and keep their items* (job is idempotent: second run abandons 0); `checkout.test.ts` *adding to the cart does not reserve stock*; reservation expiry in `orders.test.ts` *expire after the payment window: stock and discount use are given back* |
| **Discount abuse** | `checkout.test.ts`: *a per-customer code can only be used once per customer*, *a single-use code survives a burst of concurrent checkouts: exactly one wins*, *a seller code does not discount another seller and expired codes are refused*, *free shipping codes waive only the shipping fee*, *shows the discount, or why it cannot be used* (minimum order); re-use after an expired order in `orders.test.ts` |
| **Duplicate webhooks** | `capstone.test.ts`: *the same event delivered five times at once pays the order once*, *different event ids for the same payment also apply once*, *the confirm response and the webhook racing each other still pay once*, *rejects unsigned, tampered and stale webhooks*, *an amount mismatch is recorded as failed*; `orders.test.ts` stale/replayed tracking events ignored |
| **Refunds** | `orders.test.ts` *return → seller approves → warehouse receives and restocks → refund succeeds*, *paid orders before shipping are refunded and restocked*; `capstone.test.ts` *concurrent refund requests with the same key create one refund; duplicate refund webhooks count once*, *refunds can never exceed what was paid, even when requested concurrently*; `admin.test.ts` dispute refunds |
| **Partial fulfilment** | `orders.test.ts` *partial shipments, over-shipment protection and warehouse scoping* |
| **Seller isolation** | `seller.test.ts` *sellers cannot read or change another seller's products or SKUs (404)*, *summarises own work only*, uploads *others cannot use your upload*; `orders.test.ts` *customers never see each other's orders; sellers see only their part*; `inventory.test.ts` *sellers see their own stock and movement history only*, *operators only act in their own warehouses* |
| **Concurrent checkout** | `capstone.test.ts` *ten customers race for one unit*, *a retried "Place order" with the same Idempotency-Key returns the same order and reserves once*; `checkout.test.ts` *never trusts client prices*, *refuses items that became unavailable* |
| Payment/order mismatch, late payments | `orders.test.ts` (INC-3 ×2) |
| Lost shipping callbacks | `orders.test.ts` (INC-5) |
| Stale stock in search | `catalog.test.ts` (INC-2) |
| Security: auth, MFA, lockout, refresh reuse, re-auth, uploads, rate limits | `auth.test.ts`, `seller.test.ts`, `admin.test.ts`, `platform.test.ts` |
| Dependency failures | `checkout.test.ts` *when the pricing engine is unreachable nothing is reserved or charged (503)*, *a payment provider outage leaves the order payable later*; `platform.test.ts` database outage → 503 + Retry-After; `catalog.test.ts` recommender fallback |
| Contract | `platform.test.ts` calls every documented operation; `openapi:check` in CI |
| UI behaviour | `flows.test.tsx`: checkout re-sends the **same** Idempotency-Key on retry, out-of-stock message, partial pick quantities, discount validation; `routes.test.ts`: BFF CSRF/origin, anonymous catalog, 401/503 handling, middleware role routing |

## Running

```bash
# API (needs PostgreSQL + Redis; PYTHON must have the three services' requirements)
cd apps/api && PYTHON=../../.venv/bin/python npm run test:coverage
npm run incident-drill
# Web
cd apps/web && npm run test:coverage
npm run test:e2e                 # starts the whole stack itself; set E2E_DATABASE_URL, PW_CHANNEL=chrome if needed
EVIDENCE=1 npx playwright test evidence --project=desktop   # screenshots → evidence/screenshots
# Python
cd services/engine && pytest --cov=app && python bench.py
cd services/recommender && pytest --cov=app && python bench.py
cd services/sandbox && pytest --cov=app
```

Every test creates its own data (fresh SKUs, fresh customers) on top of the seed, so tests are independent and can
be re-run on the same database.

## A defect found by the end-to-end suite

Playwright intermittently found a click on a product tile or on *Go to checkout* that fetched the next page but never
showed it (about 1 in 3 fresh page loads; never in unit tests). Reproduced with a script that loaded the search page
in 16 fresh browser contexts and clicked the first result: 4–5 navigations hung. Bisecting showed it only happened for
**prefetched dynamic routes while a root-level `app/loading.tsx` existed** — the prefetch stored the loading boundary
and the following navigation never committed (a Next.js App Router issue with root loading boundaries on dynamic
routes). Fix: removed the root `loading.tsx` (every page already renders its own accessible loading state through
`QueryState`); 32/32 navigations then succeeded, and the E2E journeys click the real links again.
