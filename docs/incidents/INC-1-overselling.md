# INC-1 — Overselling the last units (SEV1)

**Summary.** During a flash sale of the *Limited Edition Retro Game Console* (1 unit), two customers both received an
order confirmation in an early build. One order could not be fulfilled.

**Detection.** `oversold_rows` on *Admin → Operations* (rows with `reserved > on_hand`) and a reconciliation query
showing two active reservations for one unit. Alert: `oversold_rows > 0` pages immediately.

**Reproduction.** 25 customers press *Place order* at the same moment for a SKU with 3 units
(`incidents.drill.ts` INC-1). With the original code (`SELECT available` → check in JavaScript → `UPDATE … SET
reserved = reserved + q`) both transactions read "1 available" before either wrote.

**Root cause.** A read-then-write check outside the write statement: classic lost update under READ COMMITTED.

**Fix.**
1. The availability check moved **into** the write: `UPDATE stock_levels SET reserved = reserved + $q WHERE … AND
   on_hand - reserved >= $q`. PostgreSQL re-evaluates the condition after waiting for a concurrent writer, so the
   loser updates 0 rows → `409 OUT_OF_STOCK` and the whole checkout rolls back.
2. Backstop: `CONSTRAINT stock_not_oversold CHECK (reserved <= on_hand)` (and `on_hand >= 0`).
3. Every change is a ledger row with a unique idempotency key, so the level can always be re-derived.

**Verification (drill evidence).** 25 concurrent checkouts → exactly 3 orders, 22 × `OUT_OF_STOCK`, stock
`on_hand 3 / reserved 3`, `oversold_rows = 0`, and a manual `UPDATE … reserved = on_hand + 1` is rejected by
`stock_not_oversold`. Capstone test: 10 racers → 1 × 201, 9 × 409. Playwright: two real browsers race; one wins.

**Prevention.** PR template + `sensitive-review` gate require stock changes to stay on the conditional-update path;
the capstone tests are required checks; `oversold_rows` alert.
