# Security (Assessment 04)

Everything here is enforced **on the server**. The web app hides pages a role cannot use, but that is a
convenience: every API route checks the role permission *and* resource ownership again.

## Threat model (what we protect against)

| Threat | Control | Tested in |
|---|---|---|
| A seller reads or edits another seller's products, stock, orders, returns, settlements | ownership helpers (`lib/ownership.ts`): every seller query is scoped by `seller_id` from the session; composite FKs make cross-seller rows impossible; another seller's id → **404** (not 403, to avoid confirming it exists) | `seller.test.ts` (*seller isolation*), `orders.test.ts` |
| A warehouse operator touches stock or shipments of a warehouse they are not assigned to | `warehouse_staff` scoping (`assertWarehouseAccess`, `warehousesOf`) | `orders.test.ts` (*warehouse scoping*), `inventory.test.ts` |
| A customer sees someone else's order, return or case | `visibleOrder` + `customer_id` scoping → 404 | `orders.test.ts` (*order privacy*) |
| Privilege escalation via self-registration | registration only creates `customer` or `seller` accounts; operator accounts are created by an admin (re-auth required) and always have MFA (`operator_mfa_required` CHECK) | `auth.test.ts`, `admin.test.ts` |
| Price tampering at checkout | the browser never sends prices; the API loads current prices from the database, the engine quotes, the API re-validates the arithmetic; an optional `expectedTotalCents` makes a price change visible (`409 PRICE_CHANGED`) instead of silently charging more | `checkout.test.ts` |
| Discount abuse | per-code total cap (DB `CHECK`), per-customer limit (checked under lock), minimum order, seller-scoped codes only discount that seller's items, expired/inactive codes rejected, redemption reversed on cancel (no "stacking" — one code per order) | `checkout.test.ts` (*discount abuse*) |
| Double charge / double order | `Idempotency-Key` + unique `(customer_id, checkout_key)`, one intent per order, one successful payment per order | `capstone.test.ts` |
| Forged or replayed provider webhooks | HMAC-SHA256 over `timestamp.rawBody`, constant-time compare, 5-minute tolerance, unique `(provider, event_id)` | `checkout.test.ts`, `capstone.test.ts` |
| Duplicate or excessive refunds | refund idempotency key, payment row lock + outstanding check, `payments_refund_cap` CHECK | `capstone.test.ts`, INC-6 drill |
| Malicious uploads | allow-list of types; **magic-byte sniffing** (PNG/JPEG/WebP signatures must match the declared type); CSV must be UTF-8 text without NUL bytes; 5 MB images / 1 MB feeds; server-generated random object keys (no user path); original file name sanitised; served with the stored content type and `X-Content-Type-Options: nosniff` | `seller.test.ts` (*uploads*) |
| SSRF through webhook URLs | the sandbox only delivers to `ALLOWED_WEBHOOK_PREFIXES`; the API only calls configured provider base URLs | `services/sandbox/tests` |
| Brute force / credential stuffing | login rate limit per IP + email, account lock after 5 failures for 15 minutes (`423 ACCOUNT_LOCKED`), constant-time dummy hash for unknown emails, generic error message | `auth.test.ts` |
| Session theft / XSS impact | tokens live in **httpOnly, SameSite=Lax, Secure (prod)** cookies set by the Next.js BFF; JavaScript never sees them; CSP and security headers at nginx + `helmet()` on the API | `apps/web/tests/api/routes.test.ts` |
| CSRF | BFF rejects any non-GET request whose `Origin` is missing or not the same host (`403`) | `routes.test.ts` |
| Token replay after logout / theft | short access tokens (15 min) bound to a session row; logout and "sign out everywhere" revoke sessions; refresh-token **rotation with reuse detection** (reusing an old refresh token revokes the whole session and is audited) | `auth.test.ts` |
| Sensitive actions from a hijacked but old session | `requireRecentReauth` (password within 5 minutes) for paying seller settlements, creating or disabling operator accounts and changing passwords; the UI asks for the password and retries | `admin.test.ts` |
| Leaking internals | errors return `{ code, message, requestId }` only; no stack traces outside development; `X-Powered-By` disabled | `platform.test.ts` |
| Secrets in logs | pino redaction of `authorization`, cookies, webhook signatures, card fields, passwords, tokens; card numbers are never stored (only SandPay's intent id, status and amounts) | `platform.test.ts` |
| Mass assignment | every body is parsed with a strict Zod schema; unknown fields are ignored; status changes only through state machines | all API tests |

## Authentication

- Passwords: bcrypt (cost 12), 12+ characters with upper, lower and a digit; change-password revokes other sessions.
- Access token: HS256 JWT (`iss=marketsphere-api`, `aud=marketsphere`, 15 minutes, carries `sid` and role).
  The API checks the session is not revoked on every request.
- Refresh token: random 256-bit, stored as SHA-256 hash, rotated on every use, 7 days.
- MFA: operators (warehouse, support, admin) must enter a 6-digit code sent by email (Mailpit locally) after the
  password; codes are stored as an HMAC, single-use, 5 minutes, 5 attempts. `MFA_DEV_ECHO=true` (local/staging demo only)
  returns the code in the response so reviewers can sign in; it is `false` in production config.

## Authorization

Two layers, both in the API:

1. **Role permissions** (`apps/api/src/lib/permissions.ts`, exposed read-only at `GET /api/v1/admin/permissions`):

   | Permission group | customer | seller | warehouse | support | admin |
   |---|:-:|:-:|:-:|:-:|:-:|
   | shop: cart, place orders, own orders, returns, reviews, open cases | ✓ | | | | |
   | sell: apply, own catalog/feeds/stock view/orders/returns/discounts/settlements/review replies | | ✓ | | | |
   | warehouse: adjust stock, pick & pack, receive returns | | | ✓ (assigned) | | ✓ (all) |
   | support: any order (read), cases, refunds, review moderation | | | | ✓ | ✓ |
   | admin: sellers, commission, platform discounts, disputes, settlements, operators, audit, reports, jobs | | | | | ✓ |

2. **Resource ownership** (`apps/api/src/lib/ownership.ts`): `sellerOf`, `ownedProduct`, `ownedSku`,
   `assertWarehouseAccess`, `warehousesOf`, `visibleOrder`. Ownership failures return 404.

## Checkout and payment safety

- Checkout needs an `Idempotency-Key`; the order total is computed server-side; nothing is reserved if the pricing
  engine is unavailable; reservations expire after 15 minutes.
- Card details are passed straight through to SandPay (sandbox) and never stored or logged; MarketSphere keeps
  the intent id, status and amounts. Only published SandPay **test** card numbers work.
- Payment success is applied only from a verified webhook or from the provider's own API (reconciler), never from
  the browser.

## Rate limits

| Limiter | Limit |
|---|---|
| login + MFA verify (IP + email/challenge) / register (IP) / refresh (IP) / re-auth (user) | 10 per 15 min · 10 per hour · 60 per min · 10 per 15 min |
| checkout / pay | 20/min · 10/min per user |
| search | 240/min per IP |
| uploads | 30/min per user |
| reviews / support cases | 10/h per user |
| nginx (production) | 10 req/min burst 5 on `/api/auth/*`, 30 req/s burst 60 elsewhere |

Limiters use Redis counters (fixed window); in single-process mode they use process memory. If Redis is
unreachable they fail open with a warning (nginx limits remain).

## Secrets

- Never committed: `.env`, `secrets/`, keys are git-ignored; `gitleaks` scans the full history in CI.
- `.env.example` and `config/environments/*.example` contain placeholders only.
- Production uses Docker secrets (`*_FILE` variables); every secret must be ≥ 32 characters or the service refuses
  to start. Render generates secrets (`generateValue`).
- Service-to-service: the API calls the engine/recommender with a short-lived service JWT (`SERVICE_TOKEN_SECRET`)
  and the sandbox with an API key; the sandbox signs webhooks with per-provider secrets.

## Audit

`audit_events` is append-only (triggers reject UPDATE/DELETE/TRUNCATE). It records sign-ins, refresh-token reuse,
seller decisions, commission changes, price changes, stock adjustments, refunds, dispute resolutions, settlement
approvals and payouts, operator creation — with actor, role, request id and before/after (never secrets or card
data). Admins browse it at **Admin → Audit trail**.

## Dependency and supply-chain checks (CI)

`npm audit --omit=dev --audit-level=high` (API, web), `pip-audit` (3 services), Trivy filesystem + image scans,
gitleaks, non-root container check, images signed with cosign and verified before deploy, Dependabot weekly.
