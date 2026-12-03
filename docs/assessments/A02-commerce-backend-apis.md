# A02 — Commerce backend APIs

**Built.** Express 5 REST API (`/api/v1`, 104 operations): seller onboarding and approval, catalog + variants, images,
bulk feeds, cart, checkout, orders, payments, cancellations, promotions (platform + seller codes), shipments, returns,
refunds, reviews, support cases, disputes, settlements, reports, operations.

**Where.** `apps/api/src/modules/*` (one folder per domain: routes → service → SQL), shared `lib/` (permissions,
ownership, state machines, validation, providers, outbox), `middleware/` (auth, validation, errors, rate limits).

**Clear state transitions.** `lib/state.ts` defines order, seller-order, shipment, return, seller, settlement,
support-case and payment machines; every change calls `assertTransition` and the `UPDATE` matches on the old status
(`409 INVALID_TRANSITION` / `CONCURRENT_UPDATE`). Consistent responses (`{data}`, `{error:{code,message,requestId}}`),
keyset pagination, filters, request ids, idempotency keys, `If-Match`.

**Tests.** `apps/api/tests/api/*.test.ts` — 106 tests (success, invalid input, permission/ownership, failure paths).
**Evidence.** `evidence/test-runs/api-tests.txt` (with coverage), `docs/api.md`, OpenAPI + Postman.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
