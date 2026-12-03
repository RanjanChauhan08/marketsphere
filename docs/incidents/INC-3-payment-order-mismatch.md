# INC-3 — Customer charged, order cancelled (SEV1)

**Summary.** A customer paid with a card that completes asynchronously. SandPay charged the card, but its
`payment_intent.succeeded` webhook never reached us (webhooks were failing for ~20 minutes). The order's 15-minute
payment window ended, the expiry job cancelled it and released the stock — the customer was charged for a cancelled
order.

**Detection.** Support case "charged but order cancelled"; on *Admin → Operations* `failed_webhooks` and a payment in
`processing` for more than 2 minutes; SandPay's charge log shows a successful charge for an intent whose order is
cancelled.

**Reproduction (drill INC-3).** `webhooks_drop` fault on, pay with `4000 0000 0000 0259` (async success), wait for
SandPay to finish, move the order's expiry into the past, run the expiry job.

**Root cause.** The expiry job trusted only webhooks: "no webhook yet" was treated as "not paid". Webhooks are
at-least-once *when they work*, but can be delayed or lost.

**Fix.**
1. `reconcilePendingPayments()` runs before every expiry pass: for orders about to expire with an open payment, it
   asks SandPay for the intent (`GET /payment_intents/{id}`) and applies a success through the same idempotent
   `applyPaymentSucceeded` the webhook uses. Provider errors leave the order alone until the next run.
2. If a payment still arrives after cancellation (e.g. the provider was down too), it is **refunded automatically,
   exactly once** (`auto-late-payment-<paymentId>` idempotency key) and the customer is told.

**Verification.** Drill: order `pending_payment` / payment `requires_payment` → after the job: `paid` / `succeeded`,
stock committed (not released). Tests: `orders.test.ts` *a paid order whose webhook was lost is reconciled…* and
*a payment that arrives after expiry is refunded automatically, once*.

**Prevention.** Rule: every state that depends on a webhook must also have a polling reconciler (same applies to
shipping, INC-5). Alerts on failed webhooks and long-`processing` payments.
