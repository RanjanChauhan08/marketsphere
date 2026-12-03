# INC-6 — The same refund issued twice (SEV1)

**Summary.** A support agent double-clicked *Issue refund* on a slow connection while a colleague refunded the same
order from another screen; SandPay also delivered the `refund.succeeded` webhook three times. Risk: refunding more
than was paid.

**Detection.** `payments.refunded_cents` approaching/over `amount_cents`; two refund rows for one order in the support
view; webhook log with repeated event ids.

**Reproduction (drill INC-6).** Two requests with the same `Idempotency-Key` + one with a different key, concurrently,
each for the full amount; then three copies of the signed refund webhook.

**Root cause (in the first design).** The refund endpoint checked "outstanding = paid − refunded" with a plain
SELECT and then inserted, so concurrent requests saw the same outstanding amount; webhooks were applied without
de-duplication.

**Fix.**
- `Idempotency-Key` required; the same key replays the first response.
- Refund creation locks the **payment row** (`FOR UPDATE`) and re-computes the outstanding amount inside the lock;
  a second full refund gets `409 REFUND_EXCEEDS_PAYMENT`.
- `CHECK (refunded_cents BETWEEN 0 AND amount_cents)` as a backstop; one live refund per return (partial unique index).
- SandPay is called with `Idempotency-Key: refund-<id>`; applying a result only moves a refund out of `pending` once.
- Webhooks are de-duplicated on `UNIQUE (provider, event_id)`.

**Verification.** Drill: of the three concurrent requests exactly **one** creates the refund (`201`); whichever
arrives second sees the payment already fully refunded inside the row lock (`409 REFUND_EXCEEDS_PAYMENT`) or, for the
repeated key while the first is still running, `409 REQUEST_IN_PROGRESS` (a later retry with that key replays the
stored response). 1 succeeded refund, 3 webhook deliveries all answered `200` (two recorded as duplicates), payment
`refunded_cents = amount_cents`.
Tests: `capstone.test.ts` *duplicate refunds* (same key, concurrent different keys never exceed the payment).

**Prevention.** Required checks on the capstone tests; refunds over 30 minutes pending alert; refund actions in the
audit trail with the agent and request id.
