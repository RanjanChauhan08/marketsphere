# A08 — Commerce third-party integrations

**Built.** Payment (SandPay), shipping (SandShip), object storage (SandStore) and email (SMTP/Mailpit) integrations with
timeouts, safe retries (only idempotent calls), provider idempotency keys, outbox-driven calls, **HMAC-signed webhooks
with timestamp tolerance**, de-duplication by event id, sequence-ordered tracking, reprocessing of failed events, and
reconcilers for lost callbacks. The sandbox itself retries deliveries with backoff, can send duplicates and can be put
into outage modes.

**Where.** `services/sandbox`, `apps/api/src/lib/providers.ts`, `modules/webhooks/routes.ts`, `lib/outbox.ts`,
`jobs/processors.ts`. Details: [integrations.md](../integrations.md), ADR-0005, ADR-0008.

**Clearly a sandbox** (not presented as production integration): [limitations.md](../limitations.md).
**Tests.** sandbox pytest (11), API `capstone.test.ts`, `checkout.test.ts`, `orders.test.ts`; drills INC-3/5/6.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
