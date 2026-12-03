# ADR-0007 — OpenAPI generated from the code

**Status:** accepted

**Decision.** `scripts/build-openapi.ts` discovers routes from the source, converts the same Zod schemas used for
validation to JSON Schema, and merges a documentation table (summary, roles, idempotency, examples). It fails on
undocumented or stale routes; CI checks drift; a test calls every documented operation. The Postman collection is
generated from the spec.

**Consequences.** Docs cannot silently drift from behaviour. Writing a new endpoint requires a doc entry (by design).
