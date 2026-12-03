# ADR-0003 — Stock reservation by conditional UPDATE, ledger as source of truth

**Status:** accepted (after INC-1)

**Options.** (a) `SELECT … FOR UPDATE` then check in code; (b) SERIALIZABLE isolation with retries; (c) a single
conditional `UPDATE … WHERE on_hand - reserved >= q`; (d) Redis counters.

**Decision.** (c) plus a CHECK constraint backstop and an append-only `stock_movements` ledger with idempotency keys.

**Why.** (c) is one round trip, needs no retry loop, cannot lose updates (PostgreSQL re-checks the predicate after
waiting for a concurrent writer) and keeps stock in the same transaction as the order. (a) works but is easier to get
wrong (lock order, forgotten `FOR UPDATE`). (b) needs retry plumbing on every write path. (d) splits the source of truth.

**Consequences.** Hot SKUs serialise on one row per warehouse — acceptable (measured: 25 concurrent checkouts in
~270 ms). Stock levels are derivable from the ledger (checked by the restore drill).
