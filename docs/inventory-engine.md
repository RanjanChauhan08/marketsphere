# Inventory reservation engine (Assessment 07)

Code: `apps/api/src/modules/inventory/service.ts` (movements, reserve/release/commit, adjustments),
`apps/api/src/modules/orders/service.ts` (checkout, payment, cancellation, expiry),
`apps/api/src/modules/fulfilment/service.ts` (shipments), `apps/api/src/modules/returns/service.ts` (restock).

## Model

```
stock_levels(sku, warehouse): on_hand, reserved          available = on_hand - reserved
stock_movements: append-only ledger, one row per change, UNIQUE idempotency_key
reservations: one per order item: active → committed | released | expired
```

| Event | Ledger kind | on_hand Δ | reserved Δ | Idempotency key |
|---|---|---|---|---|
| goods received / count correction / damage | `receive` / `adjust` / `damage` | ± q | 0 | the operator's `Idempotency-Key` (e.g. delivery-note number) |
| checkout reserves | `reserve` | 0 | + q | `reserve:<order item>` |
| payment succeeds | `commit` | − q | − q | `commit:<reservation>` |
| order cancelled / payment window ends | `release` | 0 | − q | `release:<reservation>` |
| return received in sellable condition | `return_restock` | + q | 0 | `restock:<return>` |

Stock leaves the warehouse count at **commit** (paid), so `available` is always what can still be sold. Shipping
does not change stock levels (the units are already committed); it updates `shipped_qty` on the order items.

## Reserve: the race-safe step

```sql
UPDATE stock_levels SET reserved = reserved + $q, updated_at = now()
 WHERE sku_id = $sku AND warehouse_id = $wh AND on_hand - reserved >= $q
```

- Candidates are warehouses with enough available stock, most available first; each candidate is tried with the
  conditional `UPDATE`. One row updated → reserved; zero rows everywhere → `409 OUT_OF_STOCK` and the **whole
  checkout transaction rolls back** (no partial order, no other line stays reserved).
- Why it is correct under concurrency: in READ COMMITTED, a second transaction that wants the same row waits for the
  first one's lock; once the first commits, PostgreSQL re-evaluates the `WHERE` against the new row version. With
  one unit left, the loser's condition is false → 0 rows. No lost update, no double reservation, no explicit lock
  ordering to get wrong. Multi-line carts lock rows in a deterministic order (by SKU id) so two carts cannot
  deadlock each other.
- Backstop: `CONSTRAINT stock_not_oversold CHECK (reserved <= on_hand)`; any bug that tried to oversell would fail
  the transaction (mapped to `409 OUT_OF_STOCK`) instead of corrupting stock.

## Expiry, release, abandoned carts

- Every order starts `pending_payment` with `payment_expires_at = now() + RESERVATION_MINUTES (15)`.
- Every 60 s the expiry job first **reconciles** payments that are still open with SandPay (a charge whose webhook
  was lost is applied, INC-3), then cancels expired orders in batches with `FOR UPDATE SKIP LOCKED` (safe with
  several workers): reservations → `expired`, ledger `release`, discount redemption reversed, customer notified.
- A payment that arrives after the order was cancelled is refunded automatically, once (`auto-late-payment-<id>`).
- Carts idle for `CART_ABANDON_HOURS` (24) are marked `abandoned` (they never held stock — only checkout reserves);
  the customer's next visit revives the cart. Abandoned carts appear in the admin funnel.

## Order and fulfilment transitions

```mermaid
stateDiagram-v2
  [*] --> pending_payment: checkout (stock reserved)
  pending_payment --> paid: payment succeeded (reservations committed)
  pending_payment --> cancelled: customer cancels / window expires (released)
  paid --> cancelled: cancelled before shipping (refund + restock)
  paid --> completed: every seller order delivered
  completed --> [*]
  cancelled --> [*]
```

Per seller: `awaiting_payment → to_fulfil → partially_shipped → shipped → delivered` (or `cancelled`).
Shipments: `label_pending → label_created → in_transit → out_for_delivery → delivered` (`exception` possible);
tracking events carry a provider sequence number, so late or replayed events are ignored.

## Idempotent stock movements

Warehouse receipts require an `Idempotency-Key`; the ledger insert uses `ON CONFLICT (idempotency_key) DO NOTHING`
and the level is only changed when the insert happened. A double-submitted delivery note therefore adds stock once.
Write-offs and corrections may not take `on_hand` below `reserved` (`409 BELOW_RESERVED`), so a stock count can't
cancel someone's paid order behind their back.

## Evidence

| Scenario | Test |
|---|---|
| 10 customers race for 1 unit → 1×201, 9×409; ledger and level consistent | `tests/api/capstone.test.ts` |
| 25 customers, 3 units (drill) | `tests/drills/incidents.drill.ts` INC-1 → `evidence/incident-drill.json` |
| two real browsers race in the UI | Playwright `journeys.spec.ts` *capstone* |
| reservation expiry releases stock and discount use | `orders.test.ts` *unpaid orders* |
| concurrent checkout of multi-line carts, partial failure rolls everything back | `checkout.test.ts` |
| duplicate receipt with same key adds stock once; write-off below reserved refused | `inventory.test.ts` |
| partial fulfilment and over-shipment protection | `orders.test.ts` *fulfilment* |
