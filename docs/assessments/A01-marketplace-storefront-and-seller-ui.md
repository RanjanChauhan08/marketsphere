# A01 — Marketplace storefront and seller UI

**Built.** Next.js 15 App Router + TypeScript + Tailwind + TanStack Query + React Hook Form/Zod.
Storefront (anonymous browsing, search with filters/sort/pagination, product details with variants and live
availability, reviews, recommendations, cart, checkout, order tracking with parcel events, returns, reviews, support)
and four portals: **seller** (dashboard, onboarding, products/variants/images, inventory, orders, returns, discounts,
bulk feeds, settlements, review replies), **warehouse** (pick & pack with partial quantities, stock receipts/corrections/
write-offs, shipments, returns in), **support** (cases with internal notes, order lookup, refunds, review moderation),
**admin** (reports with GMV chart and funnel, low stock, sellers, discounts, disputes, settlements, operators, audit,
operations).

**Where.** `apps/web/src/app/(store)/**`, `apps/web/src/app/{seller,warehouse,support,admin}/**`,
`apps/web/src/components/{store,seller,warehouse,support,admin,shared}`; BFF `src/app/api/**`; route guard
`src/middleware.ts` + `requireRole` layouts.

**Design.** Server components for chrome and guards, client components for data (TanStack Query, polling where state
changes server-side). Tokens never reach JavaScript (BFF + httpOnly cookies). Accessibility: semantic landmarks, skip
link, labelled controls, `role=status/alert` messages, keyboard-only flows, visible validation; loading/empty/error
states everywhere (`QueryState`, `EmptyState`). Responsive: mobile smoke test on a Pixel 7 viewport asserts no
horizontal overflow. Business rules are enforced by the API — the UI only gives fast feedback.

**Tests.** `apps/web/tests` (34: checkout idempotency key reuse, out-of-stock handling, partial pick, discount
validation, BFF/middleware), Playwright `journeys.spec.ts` + `smoke.spec.ts` (9).
**Evidence.** `evidence/screenshots/00..18-*.png`, `evidence/test-runs/web-tests.txt`, Playwright report (CI artifact).

Back to the [assessment index](../assessments.md) · [README](../../README.md)
