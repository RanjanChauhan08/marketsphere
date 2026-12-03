# ADR-0001 — One business API, small Python services around it

**Status:** accepted

**Context.** The brief requires Next.js, Express as the primary business API and FastAPI for bounded processing.
Splitting orders, inventory and payments into separate services would force distributed transactions for exactly
the operations that must be atomic (checkout = price + reserve + order + discount use).

**Decision.** Express owns all business data and every multi-row invariant in one PostgreSQL database. Python services
are **stateless calculators or derived-data services** (pricing/feeds/settlement maths; recommendations) plus a
provider sandbox that plays the external world. They never write business tables.

**Consequences.** Checkout is one local transaction; no sagas. The engine is on the checkout path, so its outage
blocks checkout — mitigated by failing **before** reserving and by the engine being stateless and fast (~11k quotes/s).
The recommender is off the critical path and has explained fallbacks.
