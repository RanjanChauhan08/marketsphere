# A07 — Inventory reservation engine

**Built.** Reservation at checkout (conditional update), expiry after 15 minutes with payment reconciliation, release on
cancel, commit on payment, restock on returns, abandoned carts, concurrent checkout protection, idempotent ledger
movements, partial fulfilment and explicit order/shipment transitions.

**Where.** `modules/inventory/service.ts`, `modules/orders/service.ts`, `modules/fulfilment/service.ts`,
`jobs/processors.ts` (schedules). Details: [inventory-engine.md](../inventory-engine.md), ADR-0003.

**Tests.** `capstone.test.ts`, `inventory.test.ts`, `orders.test.ts`, `checkout.test.ts`; drill INC-1; Playwright race.
**Evidence.** `evidence/incident-drill.json` (25 vs 3 units), `evidence/capstone-*.json`, test runs.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
