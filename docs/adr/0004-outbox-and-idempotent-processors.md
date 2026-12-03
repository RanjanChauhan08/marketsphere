# ADR-0004 — Transactional outbox, at-least-once jobs, idempotent processors

**Status:** accepted

**Decision.** Business transactions write `outbox_events` rows; a relay pushes them to BullMQ (or runs them inline
when there is no Redis). Processors are idempotent (provider idempotency keys, unique constraints, state checks).
Jobs that exhaust retries go to `failed_jobs` with a retry button.

**Why.** No "order paid but email/label/refund never requested" after a crash, and no double effects when a job is
retried. The same code runs with or without Redis (Render free plan).

**Consequences.** Effects are eventually consistent (seconds). Every new processor must document its idempotency.
