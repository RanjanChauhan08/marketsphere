# INC-5 — Parcels delivered but shown "label created" (SEV3)

**Summary.** SandShip's callbacks to our webhook failed for several hours (their side returned errors after a
deploy). Parcels kept moving and were delivered, but customers and sellers saw *Label created*; returns could not be
requested because nothing was "delivered".

**Detection.** `stale_shipments` (not delivered, no update for 1 h) on the operations dashboard; support cases
"where is my parcel"; SandShip's delivery log full of failed attempts.

**Reproduction (drill INC-5).** `shipping_callbacks_down` fault on, advance the parcel three times at the carrier
(in transit → out for delivery → delivered), confirm our status is still `label_created` and `stale_shipments ≥ 1`.

**Root cause.** Status came only from callbacks; there was no pull path when pushes failed.

**Fix.** `reconcile-shipments` job (every 10 minutes): for shipments not updated for an hour, fetch the shipment from
SandShip and apply the missing tracking events **in sequence order** through the same code as the webhook (events
whose `seq` is not newer are ignored, so a late callback after reconciliation changes nothing). Delivery then unlocks
returns and completes the order.

**Verification.** Drill: `label_created` + `stale_shipments 1` → after reconciliation `delivered` with 3 events
applied. Test: `orders.test.ts` *lost callbacks are recovered by reconciliation (INC-5)*; stale/out-of-order events
test.

**Prevention.** Reconciler for every webhook-driven state (see INC-3); `stale_shipments` alert (> 10).
