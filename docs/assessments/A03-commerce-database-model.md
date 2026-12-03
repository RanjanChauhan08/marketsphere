# A03 — Commerce database model

**Built.** 42 tables in 7 forward-only migrations: products, SKUs, sellers, warehouses, **stock levels + append-only
stock ledger**, **reservations**, carts, orders, seller orders, line items, discounts + redemptions, payments,
webhook events, refunds, shipments, returns, reviews, **settlements + lines (commissions)**, audit.

**Where.** `apps/api/src/db/migrations/*.sql`; [database.md](../database.md) (ER diagram, constraint table,
transactions, indexes); `docs/diagrams/er-diagram.png`.

**Concurrency / duplicates / transactions.** Conditional stock update + `stock_not_oversold`; unique
`(customer_id, checkout_key)`; one successful payment per order (partial unique index); `payments_refund_cap`;
unique `(provider, event_id)`; composite seller FKs; append-only ledgers via triggers; each sale/refund settled once.

**Tests.** `inventory.test.ts` (*the ledger always sums to the stock levels, and cannot be edited*), `capstone.test.ts`
(*the database refuses an oversold stock row even if code tried*), migration checks in CI.
**Evidence.** `evidence/test-runs/api-tests.txt`, `evidence/backup-restore-drill.txt` (integrity checks after restore).

Back to the [assessment index](../assessments.md) · [README](../../README.md)
