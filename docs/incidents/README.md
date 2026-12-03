# Incident simulations (Assessment 15)

Each incident was **reproduced for real** against the running services (PostgreSQL, Redis, pricing engine,
SandPay/SandShip), then detected, contained, fixed and covered by a regression test. The drill suite
(`cd apps/api && npm run incident-drill`) re-runs all six and writes `evidence/incident-drill.json`; the console output
of the last run is in `evidence/test-runs/incident-drills.txt`.

| # | Incident | Severity | Root cause (short) | Fix | Regression test |
|---|---|---|---|---|---|
| [INC-1](INC-1-overselling.md) | Overselling the last units | SEV1 | read-then-write stock check in the first design (race window) | single conditional `UPDATE` + `stock_not_oversold` CHECK + ledger | `capstone.test.ts`, drill INC-1 |
| [INC-2](INC-2-stale-stock.md) | Search shows stock that is gone | SEV2 | cache version bumped **before** commit; warehouse UI sent negative write-offs that the API rejected | bump after commit (`afterCommit`); UI sends positive counts | `catalog.test.ts`, drill INC-2 |
| [INC-3](INC-3-payment-order-mismatch.md) | Customer charged, order cancelled | SEV1 | payment webhook lost; expiry job trusted only webhooks | reconcile with SandPay before expiring; auto-refund late payments | `orders.test.ts` (2 tests), drill INC-3 |
| [INC-4](INC-4-slow-search.md) | Slow search on a large catalog | SEV3 | planner costed the trigram operator as trivial → sequential scan; stock aggregated over the whole table | migration 007 (operator cost) + LATERAL stock sum | drill INC-4 (asserts index use) |
| [INC-5](INC-5-failed-shipping-callback.md) | Parcels delivered but shown "label created" | SEV3 | carrier callbacks failing; no polling fallback in the first design | `reconcile-shipments` job + `stale_shipments` metric | `orders.test.ts`, drill INC-5 |
| [INC-6](INC-6-duplicate-refund.md) | Same refund issued twice | SEV1 | double click + second agent + duplicate webhook | idempotency key, row lock + outstanding check, CHECK constraint, unique event id | `capstone.test.ts`, drill INC-6 |

Severity: **SEV1** money lost or oversold stock · **SEV2** customers see wrong information that leads to bad orders ·
**SEV3** degraded experience, no data harm. Process: [operations/runbook.md](../operations/runbook.md).
