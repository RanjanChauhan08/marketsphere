# MarketSphere web (Assessment 01)

Next.js 15 (App Router) + React 19 + Tailwind CSS + TanStack Query + React Hook Form/Zod.

- **Storefront** (`src/app/(store)`): anyone can browse and search; cart, checkout and the account area need a
  customer sign-in (`/login?next=…` brings you back).
- **One portal per operator role**: `/seller`, `/warehouse` (also admins), `/support` (also admins), `/admin`.
  `src/middleware.ts` and each portal's `layout.tsx` (server-side `requireRole`) keep users in their own area.
- **Sessions**: tokens live only in httpOnly cookies (`ms_at`, `ms_rt`); the browser talks to `/api/bff/*`, a
  server-side proxy that adds the bearer token, refreshes it, forwards `Idempotency-Key`/`If-Match`/file uploads,
  blocks cross-site writes (Origin check), lets anonymous catalog GETs through and only exposes the API areas the UI
  needs.
- **The UI is never the control**: hiding a button is convenience; the API enforces roles, ownership, stock and money
  rules. Forms validate with Zod for fast feedback and show the API's field errors and safe messages.
- **Checkout safety in the UI**: one Idempotency-Key per checkout attempt (a retry or double click re-sends the same
  key), the expected total is sent so a price change is shown instead of charged.
- Accessibility: labelled controls, `aria-invalid` errors, `role=status/alert` messages, skip link, keyboard-operable
  flows, responsive layout (mobile project in Playwright).

Tests: `tests/unit` (validation, formatting, roles, safe redirects), `tests/components` (checkout, cart, pick & pack,
discounts with a mocked API), `tests/api` (BFF proxy, sign-in route handlers, middleware), `tests/e2e` (Playwright,
full stack; `EVIDENCE=1` captures `evidence/screenshots`).
