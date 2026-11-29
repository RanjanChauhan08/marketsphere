# MarketSphere API (Assessments 02, 03, 04, 07, 08, 12, 13)

Express 5 + TypeScript + PostgreSQL (raw SQL through `pg`, no ORM — ADR-0002) + Redis/BullMQ.

```
src/
  config/env.ts              validated configuration (fails fast; NAME_FILE secrets; shared-server DB; Render URL)
  db/migrations/*.sql        schema (checksummed runner); seed.ts = synthetic marketplace; tx.ts (+ afterCommit)
  lib/permissions.ts         role → permission map (least privilege)
  lib/ownership.ts           seller / warehouse / customer resource ownership (404 when not yours)
  lib/state.ts               state machines + optimistic concurrency (If-Match)
  lib/providers.ts           SandPay / SandShip / SandStore / engine / recommender clients (timeouts, safe retries)
  lib/outbox.ts, notify.ts   transactional outbox, notifications (deduplicated)
  middleware/                auth (JWT + session), validation (Zod), errors, rate limits, request ids
  modules/
    auth, me                 sign-up/in, MFA by email for operators, refresh rotation + reuse detection, re-auth
    catalog                  categories, search (full text + trigram, cached by catalog version), product pages, media
    recommendations          model refresh + fallbacks
    inventory                stock levels, ledger, reserve / release / commit, adjustments
    orders                   cart, pricing (engine), checkout, payment, cancellation/expiry + reconciliation, refunds
    webhooks                 SandPay / SandShip: verify, record, apply
    fulfilment, warehouse    shipments (partial), labels, tracking, reconciliation; pick list, stock, returns in
    returns, reviews         return requests/decisions/receipt, verified reviews
    seller                   onboarding, catalog, uploads, feeds, discounts, orders, returns, settlements, reviews
    customer, support        account area; support desk, refunds, moderation
    settlements, admin       payouts; sellers, commission, discounts, disputes, users, audit, operations, reports
  jobs/                      outbox dispatcher, BullMQ workers, inline runner (no Redis), processors, schedules
scripts/
  build-openapi.ts           generates openapi.yaml from routes + Zod schemas (CI fails on drift)
  capstone.ts                capstone against a running stack → evidence/capstone-*.json
  e2e-stack.mjs              starts API + worker + Python services for Playwright
tests/
  api/*.test.ts              integration tests (real PostgreSQL, Redis, engine, recommender, sandbox)
  unit/                      pure functions
  drills/                    incident drills (npm run incident-drill → evidence/incident-drill.json)
```

Commands: `npm run dev`, `npm run dev:worker`, `npm run migrate`, `npm run seed`, `npm run db:reset`, `npm test`,
`npm run test:coverage`, `npm run incident-drill`, `npm run capstone`, `npm run openapi`, `npm run lint`,
`npm run typecheck`. Configuration: `.env.example` and `src/config/env.ts`.
