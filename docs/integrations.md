# Third-party integrations (Assessment 08)

Real payment and shipping providers can't be used with synthetic data, so the repository ships a **provider
sandbox** (`services/sandbox`) that behaves like one: API keys, provider-side idempotency, asynchronous outcomes,
**HMAC-signed webhooks with retries and duplicate delivery**, outages on demand. It is clearly a sandbox — nothing
is presented as a production integration ([limitations](limitations.md)). Swapping in Razorpay/Stripe or a real
carrier means replacing the client in `apps/api/src/lib/providers.ts`; webhook handling stays the same.

| Integration | Sandbox | MarketSphere side |
|---|---|---|
| Payments | **SandPay**: payment intents, confirm with test cards (sync success/decline, async success), refunds, charge log | `providers.ts` `sandpay.*`, `orders/service.ts`, `orders/refunds.ts`, `webhooks/routes.ts` |
| Shipping | **SandShip**: create shipment (label + tracking number), status advances (manually or every N s), tracking webhooks with sequence numbers | `fulfilment/service.ts`, `webhooks/routes.ts` |
| Object storage | **SandStore**: put/get objects by key (product images, CSV feeds) on a volume | `providers.ts` `storage.*`, `seller/catalog.ts`, `catalog/routes.ts` (`/media/img/:file`) |
| Email | **SMTP → Mailpit** locally (any SMTP server in other environments); in-app notification log always | `lib/notify.ts`, `lib/channels.ts`, `jobs/processors.ts` |

## Outbound calls (API → provider)

- **Timeouts** on every call (`PROVIDER_TIMEOUT_MS`, default 5 s; 20 s on Render where services may be waking up).
- **Retries only when safe**: GETs, and POSTs that carry an `Idempotency-Key` (provider de-duplicates), with
  exponential backoff + jitter, max 3 attempts. Errors map to `503 PROVIDER_UNAVAILABLE` (retry later) or
  `422 PROVIDER_REJECTED` (e.g. card declined) — never a raw provider error to the user.
- **Idempotency keys** derived from our own ids: `order-<orderId>` (intent), `confirm-<attemptKey>`, `shipment-<id>`,
  `refund-<id>`. A crash between "provider did it" and "we recorded it" is therefore safe to retry.
- Provider calls that follow a business change go through the **outbox** (same transaction as the change), so a label
  or refund is never forgotten and never requested twice.

## Inbound webhooks (provider → API)

`POST /api/v1/webhooks/sandpay` and `/sandship`, mounted with `express.raw` **before** the JSON parser:

1. **Verify** `X-Sandpay-Signature: t=<unix>,v1=<hex>` = HMAC-SHA256(secret, `"<t>.<raw body>"`), constant-time
   compare, |now − t| ≤ 300 s (replay window). Bad/missing/old → `400 INVALID_SIGNATURE`, nothing stored.
2. **Record** in `webhook_events` with `UNIQUE (provider, event_id)`. A duplicate increments `deliveries` and is
   acknowledged `200 {"duplicate": true}` without being processed again.
3. **Apply** in a transaction with row locks: `payment_intent.succeeded/failed`, `refund.succeeded/failed`,
   `shipment.updated` (ignored if its `seq` is not newer than the last applied one). Outcome `applied` / `ignored` /
   `failed` is stored with the reason.
4. **Acknowledge** quickly. Business rejections (unknown intent, amount mismatch) are recorded as `failed` and still
   answered 200 so the provider stops retrying; admins can **reprocess** them from *Admin → Operations*.
   Infrastructure errors (DB down) answer 5xx so the provider retries later.

The sandbox retries failed deliveries with exponential backoff (6 attempts), can send N copies of an event
(`X-Sandbox-Duplicate-Webhooks`), and keeps a delivery log that can be re-sent (`/_sandbox/deliveries/{id}/redeliver`).

## When callbacks never come (reconciliation)

| Lost signal | Detection | Recovery |
|---|---|---|
| payment webhook | order still `pending_payment` near its expiry; payment `processing` > 2 min | expiry job asks SandPay `GET /payment_intents/{id}` and applies success before cancelling (INC-3) |
| payment after cancellation | webhook for a cancelled order | automatic refund, once (`auto-late-payment-<payment>`) |
| shipping callbacks | `stale_shipments` (no update for 1 h) on the operations dashboard | `reconcile-shipments` job polls SandShip every 10 min and applies missed events in sequence (INC-5) |
| refund outcome | refunds `pending` > 10 min | `retry-refunds` job resends with the same idempotency key (provider returns the original result) |

## Fault injection (for demos, tests and drills)

`POST /_sandbox/faults` (needs `X-Sandbox-Key`): `payments_down`, `refunds_down`, `webhooks_drop`,
`shipping_callbacks_down`. Used by `checkout.test.ts`, `orders.test.ts`, the incident drills and the demo script.

## Email

Order confirmation, payment received/failed, shipped/delivered, return decisions, refunds, seller "new order",
MFA codes. Each notification has a `dedupe_key`, so a retried job never sends the same email twice. Locally every
message is visible in Mailpit (http://localhost:8325). Email failures are retried; messages stuck in `queued` longer
than `NOTIFICATION_DELAY_ALERT_SECONDS` show up as `delayed_emails` on the operations dashboard.
