# ADR-0005 — Webhooks: verify raw body, record by event id, apply under lock, reconcile by polling

**Status:** accepted (refined after INC-3 and INC-5)

**Decision.** HMAC over `timestamp.rawBody` with a 5-minute window; `UNIQUE (provider, event_id)`; apply in a
transaction with row locks; acknowledge 200 for business rejections (store as `failed`, reprocessable) and 5xx only
for infrastructure errors. Every webhook-driven state also has a polling reconciler.

**Consequences.** Duplicate, replayed, reordered and lost events are all safe. Requires provider APIs that can be
polled (SandPay intents, SandShip shipments).
