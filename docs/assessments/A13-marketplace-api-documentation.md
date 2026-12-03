# A13 — Marketplace API documentation

**Built.** Generated OpenAPI 3.1 (104 operations: catalog, seller, cart, checkout, payment, shipping, returns, reviews,
settlements, webhooks…), Swagger UI at `/api/docs`, generated Postman collection with sign-in scripts, id capture,
idempotency keys and **signed webhook examples**; error and convention reference.

**Where.** `apps/api/openapi.yaml`, `apps/api/scripts/build-openapi.ts`, `docs/api/marketsphere.postman_collection.json`,
`scripts/openapi_to_postman.py`, [api.md](../api.md). CI fails on drift; a test calls every documented operation.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
