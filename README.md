# MarketSphere — Multi-Vendor Commerce, Inventory & Order Platform

A working multi-vendor marketplace built for **Project 04** of the Orion LMS advanced track. Sellers onboard,
list products with variants (SKUs) and manage discounts; warehouse operators receive stock and pick, pack and ship
orders; customers search, buy, pay (sandbox), track parcels, return items and write reviews; support agents
handle cases and refunds; marketplace administrators approve sellers, set commission, resolve disputes and pay
seller settlements.

> **Synthetic data and sandboxes only.** Every seller, product, customer and order is generated. Payments go to
> **SandPay**, shipping to **SandShip** and files to **SandStore**, which are provider sandboxes built in
> this repository (`services/sandbox`). They behave like real providers (signed webhooks, retries, duplicate
> delivery, outages you can switch on), but no real money or parcel ever moves. See
> [docs/limitations.md](docs/limitations.md).

| | |
|---|---|
| Storefront + portals | Next.js 15 (App Router) · React 19 · TypeScript · Tailwind · TanStack Query · React Hook Form + Zod |
| Business API | Node.js 22 · Express 5 · TypeScript · PostgreSQL 16 (raw SQL via `pg`) · Redis 7 · BullMQ |
| Python services | FastAPI + Pydantic: **pricing & feed engine**, **recommendation service**, **provider sandbox** |
| Quality | Vitest + Supertest (API), Vitest + React Testing Library (web), pytest + HTTPX (Python), Playwright (E2E) |
| Delivery | Docker / Docker Compose · GitHub Actions (CI, release, signed images, gated deploy with rollback) |
| Docs | Generated OpenAPI 3.1 (`/api/docs`), Postman collection, ADRs, runbook, incident post-mortems |

## Contents

- [What is in the box](#what-is-in-the-box)
- [Quick start (Docker)](#quick-start-docker)
- [Local development without Docker](#local-development-without-docker)
- [Demo accounts](#demo-accounts)
- [Tests](#tests)
- [The capstone: last unit + duplicate payment events](#the-capstone)
- [Deployment](#deployment)
- [Repository layout](#repository-layout)
- [Documentation map (assessments A01–A15)](#documentation-map)

## What is in the box

```mermaid
flowchart LR
  subgraph Browser
    S[Storefront] --- P[Seller / Warehouse / Support / Admin portals]
  end
  Browser -- HTTPS --> NX[nginx<br/>TLS, HSTS, CDN-style cache]
  NX --> WEB[Next.js web<br/>BFF: httpOnly cookies]
  WEB -- Bearer JWT --> API[Express API<br/>business rules, RBAC, ownership]
  API --> PG[(PostgreSQL<br/>system of record)]
  API --> RD[(Redis<br/>queues, cache, rate limits)]
  WK[Worker<br/>BullMQ: outbox, emails,<br/>labels, refunds, schedules] --> PG
  WK --> RD
  API -- service token --> ENG[Pricing & feed engine<br/>FastAPI]
  API -- service token --> REC[Recommender<br/>FastAPI]
  API & WK -- API key + Idempotency-Key --> SBX[Provider sandbox<br/>SandPay · SandShip · SandStore]
  SBX -- signed webhooks --> API
  WK -- SMTP --> MAIL[Mailpit<br/>email sandbox]
```

- **Storefront**: home, full-text + typo-tolerant search with filters/sort, product pages with variants and live
  availability, "customers also bought" (with an explained fallback), cart, checkout with discount codes, SandPay
  test-card payment, order tracking with parcel events, returns, reviews, support cases.
- **Seller portal**: onboarding (KYC-style application), dashboard, products + variants + image upload, price
  changes with optimistic locking, inventory by warehouse, orders (only their part), returns decisions, seller
  discount codes, **bulk CSV price/catalog feeds**, settlements with line detail, review replies.
- **Warehouse portal**: pick & pack queue with **partial shipments**, stock receipts / count corrections /
  write-offs against an append-only ledger, shipment tracking, receiving returns (restock or write off).
- **Support desk**: case queue, threads with internal notes, order lookup, goodwill/partial refunds (capped and
  idempotent), review moderation.
- **Admin console**: GMV/commission/funnel reports, low stock, seller approval/suspension/commission, marketplace
  discounts, dispute resolution, settlement generation → approval → payout (re-auth required), operator accounts
  (MFA enforced), append-only audit trail, operations dashboard (webhooks, failed jobs, reservations, stale shipments).

## Quick start (Docker)

Prerequisites: Docker Desktop (or Docker Engine + Compose v2). Nothing else.

```bash
cp .env.example .env        # then replace every "replace-with-..." value (32+ random characters each)
docker compose up --build   # first build takes a few minutes
```

| Service | URL |
|---|---|
| Storefront and portals | http://localhost:3300 |
| API + Swagger UI | http://localhost:4300/api/docs · health: `/health`, `/ready`, metrics: `/metrics` |
| Email sandbox (Mailpit) | http://localhost:8325 |
| Provider sandbox (fault injection, deliveries) | http://localhost:8330/docs (needs `X-Sandbox-Key`) |

The `migrate` and `seed` one-shot containers create the schema (7 migrations, 42 tables) and the synthetic demo
data (5 sellers, 24 products, 3 warehouses, ~90 historical orders, reviews, support cases). On Windows you can
double-click `scripts/windows/start-local.cmd`.

## Local development without Docker

Prerequisites: Node.js 22, Python 3.12+, PostgreSQL 16, Redis 7.

```bash
# Python services (one virtualenv is fine)
python -m venv .venv && . .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r services/engine/requirements-dev.txt -r services/recommender/requirements-dev.txt -r services/sandbox/requirements-dev.txt
(cd services/engine && SERVICE_TOKEN_SECRET=... uvicorn app.main:app --port 8000) &
(cd services/recommender && SERVICE_TOKEN_SECRET=... uvicorn app.main:app --port 8100) &
(cd services/sandbox && SANDBOX_API_KEY=... SANDPAY_WEBHOOK_SECRET=... SANDSHIP_WEBHOOK_SECRET=... uvicorn app.main:app --port 8300) &

# API (reads the same variables as docker-compose.yml; see apps/api/src/config/env.ts for every option)
cd apps/api && npm ci
npm run migrate && npm run seed      # or: npm run db:reset (drop, migrate, seed)
npm run dev                          # http://localhost:4000
npm run dev:worker                   # or JOB_BACKEND=inline RUN_JOBS_IN_API=true to run jobs in the API process

# Web
cd apps/web && npm ci
API_URL=http://localhost:4000 JWT_ACCESS_SECRET=<same as API> SHOW_DEMO_ACCOUNTS=true npm run dev   # http://localhost:3000
```

## Demo accounts

All passwords are `Password123!`. Operator accounts (warehouse, support, admin) require a one-time code; in
local/staging demo mode (`MFA_DEV_ECHO=true`) the code is shown on screen and also lands in Mailpit.

| Role | Email |
|---|---|
| Customer | `asha@marketsphere.test` (has delivered and in-transit orders), `ravi@…`, `meera@…`, `customer01..40@…` |
| Seller | `seller.techhaven@marketsphere.test`, `seller.urbanthreads@…`, `seller.homenest@…`, `seller.trailpeak@…` |
| Seller (pending approval) | `seller.newbie@marketsphere.test` |
| Warehouse operator | `warehouse.blr@marketsphere.test` (BLR1, MUM1) · `warehouse.del@…` (DEL1) |
| Support agent | `support@marketsphere.test` |
| Marketplace admin | `admin@marketsphere.test` |

SandPay test cards: `4242 4242 4242 4242` succeeds · `4000 0000 0000 0002` declined ·
`4000 0000 0000 9995` insufficient funds · `4000 0000 0000 0259` succeeds asynchronously (webhook only).
Discount codes: `WELCOME10`, `FREESHIP`, `TECH500` (TechHaven only), `FLASH1` (one use in total).
The **last unit** demo product is *Limited Edition Retro Game Console* (`TH-RETRO-LTD`, 1 in stock).

## Tests

| Suite | Command | Count |
|---|---|---|
| API (Vitest + Supertest, real PostgreSQL/Redis + the 3 Python services) | `cd apps/api && npm test` / `npm run test:coverage` | 106 tests, 11 files, ~87 % lines |
| Incident drills (writes `evidence/incident-drill.json`) | `cd apps/api && npm run incident-drill` | 6 drills |
| Web (Vitest + RTL + route handlers + middleware) | `cd apps/web && npm test` | 34 tests |
| End-to-end (Playwright: full stack, desktop + mobile) | `cd apps/web && npm run test:e2e` | 9 tests |
| Pricing & feed engine (pytest + HTTPX) | `cd services/engine && pytest` | 34 tests |
| Recommender | `cd services/recommender && pytest` | 10 tests |
| Provider sandbox | `cd services/sandbox && pytest` | 11 tests |

The API tests need `PYTHON` pointing at an interpreter with the services' requirements (they start the engine,
recommender and sandbox themselves) and a PostgreSQL at `TEST_DATABASE_URL`
(default `postgres://postgres@localhost:5432/marketsphere_test`). Results from the last run are in
[docs/testing.md](docs/testing.md) and `evidence/`.

## The capstone

> Two customers attempt to buy the last item simultaneously. Only one may reserve it. Duplicate payment events
> must not create duplicate orders or refunds.

How it is guaranteed (details in [docs/inventory-engine.md](docs/inventory-engine.md)):

1. **One reservation for the last unit** — checkout reserves with a single conditional statement,
   `UPDATE stock_levels SET reserved = reserved + $q WHERE … AND on_hand - reserved >= $q`. PostgreSQL row locking
   makes the second transaction re-check the condition after the first commits, so it updates 0 rows and the
   whole checkout rolls back with `409 OUT_OF_STOCK`. A `CHECK (reserved <= on_hand)` constraint is the backstop.
2. **One order per click** — `POST /checkout` requires an `Idempotency-Key`; `orders(customer_id, checkout_key)` is
   unique, so a retried or double-clicked request returns the same order (`Idempotent-Replayed: true`).
3. **One payment per order** — one SandPay intent per order (provider idempotency key `order-<id>`), a partial unique
   index allows only one `succeeded` payment per order, and the webhook handler locks the payment row.
4. **Duplicate webhooks are no-ops** — `webhook_events(provider, event_id)` is unique; repeats are acknowledged
   (`200`) and recorded as `ignored`. Signatures (HMAC-SHA256 over `timestamp.body`, 5-minute tolerance) are
   verified on the raw body first.
5. **Refunds can't double** — each refund has a unique idempotency key, the payment row is locked while the
   outstanding amount is checked, `CHECK (refunded_cents <= amount_cents)` is the backstop, and SandPay is called
   with `Idempotency-Key: refund-<id>`.

Proof: `apps/api/tests/api/capstone.test.ts` (10 racers → exactly 1×201 + 9×409; 5 duplicate webhooks → 1 payment;
concurrent refunds never exceed the payment), the Playwright test *“capstone: two shoppers race for the last unit”*
(two real browsers), and `npm run capstone` against any running stack (writes `evidence/capstone-*.json`).

## Deployment

- **Production-like VM** (the documented target): `docker-compose.prod.yml` adds nginx (TLS via Let's Encrypt, HSTS,
  security headers, CDN-style caching of hashed assets and product images), Docker secrets, read-only containers,
  an internal-only data network (PostgreSQL/Redis unreachable from outside), encrypted daily backups and a restore
  drill. See [docs/deployment.md](docs/deployment.md).
- **Managed hosting (Render)**: `render.yaml` blueprint for a live demo (HTTPS on `*.onrender.com`, private
  database, health checks). See the Render section of the deployment guide.
- **CI/CD**: every push runs lint, types, tests (API, web, 3 Python services), migration checks, OpenAPI/Postman
  drift, E2E, secret/dependency/container scans and image builds. A `vX.Y.Z` tag builds, signs (cosign) and pushes
  images to GHCR and deploys to **staging**; **production** is a manual, approval-gated deploy with automatic
  rollback. See [docs/ci-cd.md](docs/ci-cd.md).

## Repository layout

```
apps/
  api/        Express API, worker, migrations, seed, OpenAPI generator, tests, capstone + incident drills
  web/        Next.js storefront and portals, BFF route handlers, unit/component/route tests, Playwright E2E
services/
  engine/     FastAPI pricing (promotions, commission), settlements, CSV price/catalog feed processing + bench
  recommender/FastAPI item-to-item recommendations with explained fallbacks + bench
  sandbox/    SandPay / SandShip / SandStore provider sandbox (signed webhooks, retries, fault injection)
infra/        nginx config, encrypted backup / restore / restore-drill
config/       per-environment settings (staging, production, test) - placeholders only
docs/         architecture, database, security, integrations, testing, CI/CD, deployment, ADRs, incidents, A01-A15
evidence/     generated evidence: test reports, drill and capstone outputs, screenshots
scripts/      Postman generator, drills, Windows helpers
.github/      CI, release, deploy, review gates, CODEOWNERS, PR and issue templates
```

## Documentation map

| | |
|---|---|
| [Assessment index A01–A15](docs/assessments.md) | where each requirement is implemented, tested and evidenced |
| [Architecture](docs/architecture.md) | services, boundaries, data ownership, data flows, sequence diagrams |
| [Database](docs/database.md) | ER diagram, constraints, transactions, indexes, migrations |
| [Security](docs/security.md) | auth, RBAC + ownership, checkout/payment safety, uploads, rate limits, secrets |
| [Inventory engine](docs/inventory-engine.md) | reservations, expiry, ledger, concurrency proof |
| [Pricing & feeds](docs/pricing-and-feeds.md) · [Recommendations](docs/recommendations.md) | the Python services |
| [Integrations](docs/integrations.md) | SandPay, SandShip, SandStore, email: signatures, retries, dedup |
| [API](docs/api.md) | conventions, errors, pagination, idempotency, OpenAPI and Postman |
| [Testing](docs/testing.md) · [Git workflow](docs/git-workflow.md) · [CI/CD](docs/ci-cd.md) · [Deployment](docs/deployment.md) | |
| [Runbook](docs/operations/runbook.md) · [Incidents](docs/incidents/README.md) | operations and the six post-mortems |
| [Demo script](docs/demo-script.md) · [Known limitations](docs/limitations.md) | |
