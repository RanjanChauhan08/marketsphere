# ADR-0008 — Build a provider sandbox instead of mocking in tests

**Status:** accepted

**Context.** Real PSP/carrier sandboxes need accounts, can't be driven into failure modes on demand, and must not be
used with fake "real" data. Unit-test mocks would not exercise signatures, retries, duplicates or timeouts.

**Decision.** `services/sandbox` implements SandPay, SandShip and SandStore with realistic contracts (API keys,
idempotency, async outcomes, signed webhooks with backoff retries, duplicate delivery, fault switches, delivery log).
Integration tests, E2E, drills and the live demo all use it.

**Consequences.** Failure paths are tested for real. It is clearly labelled a sandbox everywhere; replacing it with a
real provider means swapping the client in `lib/providers.ts` and the webhook payload mapping.
