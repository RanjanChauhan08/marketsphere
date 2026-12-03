# A04 — Marketplace security

**Built.** Seller ownership (404 for other sellers' data, composite FKs), customer order privacy, admin-only
permissions + re-auth for payouts/operators, MFA for operators, refresh-token rotation with reuse detection, secure
checkout (server prices, idempotency, sandbox-only cards, signed webhooks), strict Zod validation, rate limits, safe
uploads (magic-byte sniffing, size limits, random keys, nosniff), CSRF/origin checks in the BFF, security headers,
secret handling, log redaction, append-only audit.

**Where.** `lib/permissions.ts`, `lib/ownership.ts`, `middleware/auth.ts`, `middleware/rate-limit.ts`,
`modules/auth/*`, `modules/seller/catalog.ts` (`sniffUpload`), `apps/web/src/app/api/bff/[...path]/route.ts`,
`infra/nginx/nginx.conf`. Full threat table: [security.md](../security.md).

**Tests.** `auth.test.ts`, `seller.test.ts` (isolation, uploads), `orders.test.ts` (privacy), `admin.test.ts`
(re-auth, operator scoping), `platform.test.ts` (headers, safe errors), web `routes.test.ts` (CSRF, middleware).
**Evidence.** `evidence/test-runs/api-tests.txt`, CI security job (gitleaks, npm audit, pip-audit, Trivy).

Back to the [assessment index](../assessments.md) · [README](../../README.md)
