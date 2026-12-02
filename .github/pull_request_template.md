## What and why

<!-- One or two sentences. Link the issue: Closes #123 -->

## Type

- [ ] feat  - [ ] fix  - [ ] hotfix  - [ ] refactor  - [ ] docs/chore

## Money, stock and access impact (explicit review)

- [ ] This change does **not** touch pricing, stock reservation, payments/refunds, settlements, webhooks, or seller/warehouse isolation
- [ ] It does. I have:
  - [ ] kept stock changes on the conditional `UPDATE … WHERE on_hand - reserved >= qty` path + ledger (no read-modify-write)
  - [ ] kept money in integer paise and refunds capped/idempotent
  - [ ] added/updated tests for the race / duplicate case (`capstone.test.ts`, `checkout.test.ts`) and the refused case (`seller.test.ts`)
  - [ ] requested the second reviewer — the `sensitive-review` label is added automatically

## Migration review (only if `apps/api/src/db/migrations/` changed)

- [ ] New file; existing migrations are never edited (CI and the runner reject changed checksums)
- [ ] Additive and backwards compatible: the previous release still runs against the new schema
- [ ] Integrity kept (composite `(id, seller_id)` FKs, CHECKs such as `stock_not_oversold`, `payments_refund_cap`, unique idempotency keys)
- [ ] Locks considered (no long `ACCESS EXCLUSIVE` on big tables; `CREATE INDEX CONCURRENTLY` where needed)
- [ ] Rollback plan written below

## How to test

## Checklist

- [ ] Tests: success path, invalid input, permission/boundary case, failure path
- [ ] `npm run lint`, `npm run typecheck`, `npm test` (api, web) and `pytest` (engine, recommender, sandbox) pass locally
- [ ] API changed → `npm run openapi` (generated spec) and `python scripts/openapi_to_postman.py`
- [ ] Synthetic data only; no secrets, no real card numbers or personal data
- [ ] Commit messages follow Conventional Commits
