# Demo script (≈ 12 minutes)

Start: `docker compose up` (or open the live Render URL; allow a minute for the free services to wake).
Passwords: `Password123!`. Operator one-time codes are shown on screen in demo mode.

1. **Storefront (anonymous, 1 min)** — home → search `headphnes` (typo-tolerant) → filter *In stock*, sort by price →
   product page: variants with live availability, reviews, "Customers also bought" with reasons.
2. **Buy (customer `asha@marketsphere.test`, 2 min)** — add *Everyday Canvas Sneakers* → cart → checkout with
   `WELCOME10` → *Place order* (double-click: still one order) → pay with `4000 0000 0000 0002` (declined, order stays
   payable) then `4242 4242 4242 4242` → order turns **Paid** when the signed SandPay webhook arrives.
3. **Capstone (2 browsers, 1 min)** — two different customers (`ravi@…` in a normal window, `meera@…` in a private
   window) put *Limited Edition Retro Game Console* (1 unit) in the cart and press *Place order* together: one gets
   the order, the other "not enough stock". Then `npm run capstone` (API) → 10 racers, duplicate webhooks, double refund →
   `CAPSTONE PASSED` + evidence JSON.
4. **Warehouse (`warehouse.blr@…`, 2 min)** — pick & pack: pack 1 of 2 units (partial shipment) → shipments page:
   label from SandShip → tracking advances → Stock: receive goods with a delivery-note number (submit twice: added once);
   try to write off reserved units → refused.
5. **Seller (`seller.urbanthreads@…`, 2 min)** — dashboard → new product with two variants → upload an image →
   publish → change a price (another tab with an old version gets "changed by someone else") → upload
   `services/engine/samples/price-feed.csv`-style CSV in *Bulk feeds* → per-row results → returns: approve a return.
6. **Support (`support@…`, 1 min)** — case queue → open a case, internal note → order lookup `MS-…` → partial refund
   (try refunding more than paid → refused) → hide a review.
7. **Admin (`admin@…`, 2 min)** — reports (GMV, funnel, top products, low stock) → approve the pending seller
   *Paper & Ink* → generate settlements for last month → approve → pay (asks for the password again) → audit trail →
   Operations: webhooks (duplicates show as *ignored*), failed jobs, stale shipments.
8. **Failure, live (1 min)** — sandbox `POST /_sandbox/faults {"webhooks_drop":true}` → pay with the async card →
   order stays unpaid → turn webhooks back on/wait for the reconciler → paid (INC-3). Or stop the engine container →
   checkout returns a friendly 503 and nothing is reserved.

Completed vs simulated: payments, shipping, storage and email are sandboxes (see [limitations](limitations.md)).
