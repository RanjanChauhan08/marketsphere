# Architecture

MarketSphere is a modular monorepo with one business API, one web application and three small Python services.
PostgreSQL is the single system of record; everything else is either stateless or a cache/queue.

## Services and responsibilities

| Service | Tech | Owns | Talks to |
|---|---|---|---|
| **web** (`apps/web`) | Next.js 15 App Router, React 19, TanStack Query, RHF + Zod, Tailwind | nothing persistent; session cookies only | API (server-side, through its BFF route `/api/bff/*`) |
| **api** (`apps/api`) | Express 5, TypeScript, `pg`, Zod, jose, BullMQ, pino, prom-client | **all business data** (42 tables): users, sellers, catalog, stock + ledger, carts, orders, payments, shipments, returns, refunds, reviews, settlements, audit | PostgreSQL, Redis, engine, recommender, sandbox |
| **worker** (same image as api) | BullMQ processors | no data of its own; drains the outbox, sends email, buys labels, sends refunds, runs schedules | PostgreSQL, Redis, sandbox, SMTP |
| **engine** (`services/engine`) | FastAPI, Pydantic | nothing (pure functions) — pricing quotes, commission, settlement maths, CSV feed validation/normalisation | — |
| **recommender** (`services/recommender`) | FastAPI, Pydantic | an in-memory model built from a snapshot the API pushes | — |
| **sandbox** (`services/sandbox`) | FastAPI, SQLite | the *provider's* view: payment intents/charges/refunds, shipments/tracking, stored objects, webhook delivery log | API webhooks (`/api/v1/webhooks/*`) |
| PostgreSQL 16 | | system of record | |
| Redis 7 | | job queues, search cache (versioned), rate-limit counters | |
| Mailpit | | email sandbox (local) | |

**Data ownership rules** (no authoritative data is duplicated):

- Prices, stock and orders live only in PostgreSQL. The engine receives the lines it must price *in the request* and
  returns a quote; the API re-checks the quote's arithmetic (`assertConsistent`) before using it.
- The recommender holds a derived, rebuildable model (co-purchase/co-view counts). Losing it costs nothing:
  the API falls back to "popular in this category" and the model is rebuilt every 15 minutes.
- The sandbox holds what a real PSP/carrier would hold. MarketSphere keeps its own copy of the *outcome*
  (payment status, refunded amount, tracking events) and reconciles against the provider when callbacks are lost.

## Component diagram

```mermaid
flowchart TB
  subgraph Client
    B[Browser: storefront + 4 portals]
  end
  subgraph Edge
    N[nginx: TLS 1.2/1.3, HSTS, CSP, rate limits,<br/>asset + image cache]
  end
  subgraph App["edge network"]
    W[web: Next.js<br/>SSR + BFF route handlers]
    A[api: Express<br/>/api/v1]
    K[worker: BullMQ]
    E[engine: FastAPI]
    R[recommender: FastAPI]
    S[sandbox: SandPay / SandShip / SandStore]
    M[Mailpit / SMTP]
  end
  subgraph Data["data network (internal: no route out, no published ports)"]
    P[(PostgreSQL)]
    Q[(Redis)]
  end
  B --> N --> W
  N -->|/api/docs, openapi.json| A
  W -->|Bearer JWT from httpOnly cookie| A
  A --> P & Q
  K --> P & Q
  A -->|service JWT| E
  A -->|service JWT| R
  A -->|API key + Idempotency-Key| S
  K -->|labels, refunds| S
  K --> M
  S -->|HMAC-signed webhooks| A
```

## Request path (browser → database → browser)

```mermaid
sequenceDiagram
  autonumber
  participant U as Browser
  participant W as Next.js (BFF)
  participant A as Express API
  participant P as PostgreSQL
  U->>W: POST /api/bff/checkout (cookie ms_at, Idempotency-Key)
  W->>W: same-origin check, read httpOnly cookie, refresh if <30 s left
  W->>A: POST /api/v1/checkout (Authorization: Bearer …, X-Request-Id)
  A->>A: requestId · auth (JWT, session not revoked) · requirePermission('orders:place') · Zod validation
  A->>P: BEGIN, lock cart, quote via engine, reserve each line (conditional UPDATE), insert order, items, reservations, outbox
  P-->>A: COMMIT (or ROLLBACK + 409 OUT_OF_STOCK)
  A-->>W: 201 {data: order} + X-Request-Id
  W-->>U: 201 (same body, tokens never reach JavaScript)
```

## Checkout, payment and the capstone

```mermaid
sequenceDiagram
  autonumber
  participant C1 as Customer A
  participant C2 as Customer B
  participant A as API
  participant P as PostgreSQL
  participant SP as SandPay
  par simultaneous "Place order" for the last unit
    C1->>A: POST /checkout (key k1)
  and
    C2->>A: POST /checkout (key k2)
  end
  A->>P: UPDATE stock_levels SET reserved=reserved+1 WHERE … AND on_hand-reserved>=1 (A)
  A->>P: same statement (B) — waits for A's row lock
  P-->>A: A: 1 row → order created, COMMIT
  P-->>A: B: re-evaluated after A commits → 0 rows → ROLLBACK
  A-->>C1: 201 order MS-…
  A-->>C2: 409 OUT_OF_STOCK
  C1->>A: POST /orders/:id/pay (test card)
  A->>SP: create intent (Idempotency-Key order-<id>) + confirm
  SP-->>A: webhook payment_intent.succeeded (signed) ×N (retries/duplicates)
  A->>P: INSERT webhook_events (provider,event_id) — duplicates hit the unique key → ack 200 "ignored"
  A->>P: lock payment row, already succeeded? ignore : mark paid, commit reservation, outbox order.paid
```

## Background work: the transactional outbox

Business transactions never call providers or send email directly. They insert an `outbox_events` row **in the same
transaction** as the business change; the relay (BullMQ worker, or the inline runner on single-process hosting)
dispatches it to a queue. Every processor is idempotent (provider idempotency keys, unique constraints, "already
done?" checks), so at-least-once delivery is safe. Failures retry with exponential backoff; jobs that exhaust their
attempts are written to `failed_jobs` and can be retried from **Admin → Operations**.

| Outbox type | Processor | Idempotency |
|---|---|---|
| `notify` | send email (SMTP → Mailpit) | `notifications.dedupe_key` unique |
| `order.paid`, `order.cancelled` | customer + seller emails, recommender events | dedupe keys per order |
| `shipment.requested` | buy a label from SandShip | `Idempotency-Key: shipment-<id>`; stored `provider_shipment_id` |
| `refund.requested` | send the refund to SandPay | `Idempotency-Key: refund-<id>`; refund status moves out of `pending` once |
| `feed.import` | run a CSV feed through the engine and apply valid rows | `feed_imports` unique (seller, kind, checksum) |

Scheduled maintenance (both runners): expire unpaid orders + reconcile payments (60 s), abandon stale carts (1 h),
reconcile shipments with SandShip (10 min), retry pending refunds (5 min), rebuild the recommender model (15 min).

## Failure behaviour (dependencies)

| Dependency down | Behaviour |
|---|---|
| PostgreSQL | `/ready` → 503 (load balancer stops routing), `/health` stays 200, requests fail with 503 + request id, no partial writes (transactions) |
| Redis | outbox rows stay undispatched and are relayed when Redis returns (nothing is lost: they are in PostgreSQL); search runs uncached; rate limiters fail open with a logged warning (nginx limits still apply) |
| Engine | checkout returns `503 PROVIDER_UNAVAILABLE` **before anything is reserved**; feeds stay `queued` and are retried |
| Recommender | product pages show "Popular in <category>" with that reason; nothing else is affected |
| SandPay | paying returns 503 with a retry hint; the order stays reserved until the payment window ends |
| SandShip callbacks | parcels keep moving at the carrier; the reconciler polls and applies the missed events (INC-5) |

## Cross-cutting

- **API conventions**: `/api/v1`, JSON `{ data }` / `{ data, page: { nextCursor } }` / `{ error: { code, message, fields?, requestId } }`,
  keyset pagination, `Idempotency-Key` on money/stock-changing POSTs, `If-Match` (row `version`) on edits.
- **Observability**: pino JSON logs with `requestId` (accepted from nginx `X-Request-Id`, returned on every response,
  propagated to providers), secrets/card fields redacted; Prometheus metrics at `/metrics` (HTTP latency histogram,
  checkout, reservation, webhook and provider-call outcomes, job outcomes, search latency, email delivery time); `/health` (liveness) and
  `/ready` (database + Redis).
- **Graceful shutdown**: on SIGTERM the API stops accepting connections, finishes in-flight requests, stops the job
  runner and closes pools; the worker finishes the current job.

See also: [database.md](database.md) · [security.md](security.md) · [inventory-engine.md](inventory-engine.md) ·
[integrations.md](integrations.md) · ADRs in [adr/](adr/).
