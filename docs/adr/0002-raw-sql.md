# ADR-0002 — Raw SQL with `pg` instead of an ORM

**Status:** accepted

**Context.** The guarantees that matter (conditional updates, `FOR UPDATE SKIP LOCKED`, partial unique indexes,
CHECK constraints, `ON CONFLICT DO NOTHING` on ledgers, `LATERAL`, full-text + trigram search) are SQL features. ORMs
hide them or need escape hatches.

**Decision.** Parameterised SQL via `pg`, small typed helpers per module, Zod at the boundaries, forward-only SQL
migrations with checksums.

**Consequences.** Reviewers see the exact statements that protect stock and money; no N+1 surprises. More SQL to
write and type by hand; mitigated by API integration tests against a real PostgreSQL (no mocks of the database).
