# Database (Assessment 03)

PostgreSQL 16 is the system of record. The schema is created by seven forward-only SQL migrations in
`apps/api/src/db/migrations` (42 tables). Queries use raw SQL through `pg` — see
[ADR-0002](adr/0002-raw-sql.md) for why no ORM: the important guarantees (conditional updates, partial unique
indexes, row locks, CHECK constraints) are expressed directly and reviewed as SQL.

| Migration | Contents |
|---|---|
| `001_identity.sql` | users (5 roles, `operator_mfa_required`), sessions, refresh tokens (rotation + reuse detection), MFA challenges, idempotency keys, **append-only** `audit_events` (trigger rejects UPDATE/DELETE); extensions `citext`, `pgcrypto`, `pg_trgm` |
| `002_sellers_catalog.sql` | sellers (onboarding status, commission), categories (commission override), products (generated `tsvector`, GIN + trigram indexes), **skus** (composite FK to `(product, seller)`), append-only `price_changes`, uploads, product images, feed imports |
| `003_inventory_carts.sql` | warehouses, warehouse staff, **stock_levels** (`stock_not_oversold`), append-only **stock_movements** ledger (unique idempotency key), carts (one active per customer), cart items |
| `004_orders_payments.sql` | discounts (`discount_cap`), orders (unique checkout key), seller orders, order items (composite FKs), **reservations**, discount redemptions, **payments** (`payments_refund_cap`, one success per order), **webhook_events** (unique provider + event id), refunds |
| `005_fulfilment_returns.sql` | shipments (event `seq`), shipment items, shipment events, returns, `refunds_one_per_return`, reviews (one per order item), support cases + messages |
| `006_settlements_operations.sql` | settlements (unique seller + period), settlement lines (each sale/refund settled once), product events (recommender input), notifications (dedupe key), outbox, failed jobs |
| `007_search_performance.sql` | planner cost for the trigram operator + rating index (INC-4) |

## Entity–relationship diagram

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : has
  USERS ||--o| SELLERS : "owns (seller role)"
  USERS ||--o{ WAREHOUSE_STAFF : "assigned (operator)"
  WAREHOUSES ||--o{ WAREHOUSE_STAFF : ""
  SELLERS ||--o{ PRODUCTS : lists
  CATEGORIES ||--o{ PRODUCTS : classifies
  PRODUCTS ||--|{ SKUS : "variants (product_id, seller_id)"
  SKUS ||--o{ PRICE_CHANGES : "history"
  PRODUCTS ||--o{ PRODUCT_IMAGES : ""
  UPLOADS ||--o{ PRODUCT_IMAGES : ""
  SELLERS ||--o{ FEED_IMPORTS : ""
  SKUS ||--o{ STOCK_LEVELS : "per warehouse"
  WAREHOUSES ||--o{ STOCK_LEVELS : ""
  SKUS ||--o{ STOCK_MOVEMENTS : "ledger"
  USERS ||--o{ CARTS : "customer"
  CARTS ||--o{ CART_ITEMS : ""
  SKUS ||--o{ CART_ITEMS : ""
  USERS ||--o{ ORDERS : places
  DISCOUNTS ||--o{ ORDERS : "applied to"
  DISCOUNTS ||--o{ DISCOUNT_REDEMPTIONS : ""
  ORDERS ||--|{ SELLER_ORDERS : "one per seller"
  SELLER_ORDERS ||--|{ ORDER_ITEMS : "(seller_order_id, seller_id)"
  SKUS ||--o{ ORDER_ITEMS : "(sku_id, seller_id)"
  ORDER_ITEMS ||--o| RESERVATIONS : holds
  ORDERS ||--o{ PAYMENTS : "max one succeeded"
  PAYMENTS ||--o{ REFUNDS : "sum <= amount"
  SELLER_ORDERS ||--o{ SHIPMENTS : ""
  SHIPMENTS ||--|{ SHIPMENT_ITEMS : ""
  ORDER_ITEMS ||--o{ SHIPMENT_ITEMS : ""
  SHIPMENTS ||--o{ SHIPMENT_EVENTS : "seq"
  ORDER_ITEMS ||--o{ RETURNS : ""
  RETURNS ||--o| REFUNDS : "one live refund"
  ORDER_ITEMS ||--o| REVIEWS : "one per item"
  SELLERS ||--o{ SETTLEMENTS : "per period"
  SETTLEMENTS ||--|{ SETTLEMENT_LINES : "sale or refund, once"
  USERS ||--o{ SUPPORT_CASES : opens
  SUPPORT_CASES ||--o{ SUPPORT_MESSAGES : ""
  USERS ||--o{ AUDIT_EVENTS : "actor (append-only)"

  SKUS {
    uuid id PK
    uuid product_id FK
    uuid seller_id FK
    text sku_code "unique per seller"
    bigint price_cents "paise, 100..100000000"
    int version "optimistic lock"
  }
  STOCK_LEVELS {
    uuid sku_id PK
    uuid warehouse_id PK
    int on_hand ">= 0"
    int reserved "CHECK reserved <= on_hand"
  }
  STOCK_MOVEMENTS {
    bigint id PK
    text kind "receive|adjust|reserve|release|commit|return_restock|damage"
    int on_hand_delta
    int reserved_delta
    text idempotency_key "UNIQUE"
  }
  ORDERS {
    uuid id PK
    text number "MS-…"
    text status "pending_payment|paid|completed|cancelled"
    text checkout_key "UNIQUE per customer"
    bigint total_cents "= subtotal - discount + shipping"
    timestamptz payment_expires_at
  }
  PAYMENTS {
    uuid id PK
    text provider_payment_id
    text status "one 'succeeded' per order"
    bigint amount_cents
    bigint refunded_cents "CHECK 0..amount"
  }
  WEBHOOK_EVENTS {
    bigint id PK
    text provider "UNIQUE with event_id"
    text event_id
    text outcome "applied|ignored|failed"
    int deliveries
  }
```

## How the schema protects the business

| Rule | Enforced by |
|---|---|
| Stock never oversold | conditional `UPDATE … WHERE on_hand - reserved >= q` + `CONSTRAINT stock_not_oversold CHECK (reserved <= on_hand)` + `on_hand >= 0` |
| Every stock number is explainable | append-only `stock_movements` (UPDATE/DELETE rejected by trigger); each movement has a unique idempotency key, so a retried receipt or reservation is applied once; the restore drill checks `sum(deltas) = stock_levels` |
| One order per checkout attempt | `UNIQUE (customer_id, checkout_key)` |
| A seller can never be attached to another seller's product/SKU/order line | composite foreign keys `(sku_id, seller_id) → skus(id, seller_id)`, `(seller_order_id, seller_id) → seller_orders(id, seller_id)`, `(product_id, seller_id) → products(id, seller_id)` |
| Money adds up | `CHECK (total_cents = subtotal_cents - discount_cents + shipping_cents)`, `CHECK (line_total_cents = unit_price_cents * quantity - discount_cents)`, amounts are `bigint` paise |
| Discount codes cannot be over-used | `CONSTRAINT discount_cap CHECK (redemptions_count <= max_redemptions)` (incremented in the checkout transaction) + per-customer limit checked under lock; reversed on cancellation |
| One successful payment per order | `CREATE UNIQUE INDEX payments_one_success_per_order … WHERE status = 'succeeded'` |
| Refunds never exceed the payment | `CONSTRAINT payments_refund_cap CHECK (refunded_cents BETWEEN 0 AND amount_cents)`; refunds have a unique idempotency key; one live refund per return (`refunds_one_per_return`) |
| A webhook is processed once | `UNIQUE (provider, event_id)` on `webhook_events` |
| Shipments never ship more than ordered | `CHECK (shipped_qty BETWEEN 0 AND quantity)` on order items, updated under row lock |
| Each sale/refund is paid out once | partial unique indexes `settlement_lines_sale_once`, `settlement_lines_refund_once`; `UNIQUE (seller_id, period_start, period_end)` |
| One review per purchased item | `UNIQUE (order_item_id)` on reviews |
| Operators always use MFA | `CONSTRAINT operator_mfa_required` |
| History cannot be rewritten | triggers reject UPDATE/DELETE on `audit_events`, `stock_movements`, `price_changes` |

## Transactions and concurrency control

Every multi-row business operation runs in one transaction (`withTransaction`): checkout (cart lock → quote →
reserve every line → order rows → discount redemption → outbox), payment application (payment row lock → order →
commit reservations → outbox), cancellation/expiry (`FOR UPDATE SKIP LOCKED` batch → release reservations → reverse
discount), shipment creation (seller-order + item locks → shipped quantities), refunds (payment row lock →
outstanding check → refund row → outbox), settlements (`ON CONFLICT DO NOTHING` per seller/period).

Decisions:

- **Stock: optimistic, conditional writes instead of `SELECT … FOR UPDATE` then check.** The decisive statement is
  the conditional `UPDATE`; PostgreSQL re-evaluates its `WHERE` against the latest committed row version after
  waiting for a concurrent writer, so two transactions cannot both take the last unit. No application-level lock.
- **Row versions** (`version` columns) + `If-Match` for human edits (products, SKUs, returns): a stale form gets
  `412 VERSION_MISMATCH` instead of silently overwriting.
- **State machines** (`apps/api/src/lib/state.ts`): every status change is validated *and* the `UPDATE` matches on
  the previous status, so two concurrent transitions cannot both succeed.
- **Cache invalidation after commit** (`afterCommit` in `db/tx.ts`): the search cache version is bumped only once a
  stock/price change is visible to other connections (INC-2).

## Indexes (measured query patterns)

| Query | Index |
|---|---|
| storefront search (full text + typo-tolerant title) | `products_search_idx` GIN (`search` tsvector), `products_title_trgm_idx` GIN trigram |
| category listing | `products_listing_idx (category_id, status, created_at DESC)`; rating sort `products_rating_idx` |
| seller's products/orders/returns | `products_seller_idx`, `seller_orders_seller_idx`, `returns_seller_idx` |
| warehouse pick list | `seller_orders_seller_idx (seller_id, status, created_at)`, `order_items_seller_order_idx`, `shipments_warehouse_idx (warehouse_id, status)` |
| expiry job | `orders_expiry_idx (payment_expires_at) WHERE status = 'pending_payment'` |
| reservations / abandoned carts | `reservations_active_idx … WHERE status = 'active'`, `carts_abandon_idx … WHERE status = 'active'` |
| outbox relay | `outbox_events_pending_idx … WHERE dispatched_at IS NULL` |
| audit / ledgers | `audit_events_created_idx (created_at DESC, id DESC)` (keyset pagination), `stock_movements_sku_idx` |

Evidence: the INC-4 drill loads 20,000 products and records the plan (`BitmapOr` over both GIN indexes) and p95
latencies in `evidence/incident-drill.json` (cold p95 117 ms → 44 ms after migration 007).

## Migrations discipline

- Forward-only, numbered SQL files; the runner stores a SHA-256 checksum per file in `schema_migrations` and
  **refuses to start if a released migration was edited**.
- Every migration runs in its own transaction; CI applies all migrations to an empty database, re-runs them
  (must be a no-op), loads the seed, and on pull requests fails if an existing migration file changed.
- Changes must be additive/backwards compatible so the previous release keeps working during a rolling deploy
  (expand → migrate data → contract in a later release).
- Migration PRs need the second reviewer (CODEOWNERS + the *Money / stock / access review* workflow).

## Seed data

`npm run seed` (idempotent: skipped when the admin user exists) creates 3 warehouses, 5 sellers (one pending),
5 categories, 24 products with stock, 4 discount codes, 43 customers, 90 historical delivered orders with payments,
shipments and ledger movements, ~1,900 product view/cart events for the recommender, 45 reviews and 2 support cases.
All names, emails (`@marketsphere.test`), GSTINs and addresses are synthetic.
