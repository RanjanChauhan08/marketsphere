# Assessments A01–A15 — where each requirement is implemented, tested and evidenced

Every assessment page lists what was built, where the code is, how it is tested and where the evidence is.

| # | Assessment | Page |
|---|---|---|
| A01 | Marketplace storefront and seller UI | [A01-marketplace-storefront-and-seller-ui.md](assessments/A01-marketplace-storefront-and-seller-ui.md) |
| A02 | Commerce backend APIs | [A02-commerce-backend-apis.md](assessments/A02-commerce-backend-apis.md) |
| A03 | Commerce database model | [A03-commerce-database-model.md](assessments/A03-commerce-database-model.md) |
| A04 | Marketplace security | [A04-marketplace-security.md](assessments/A04-marketplace-security.md) |
| A05 | Python pricing and feed engine | [A05-python-pricing-and-feed-engine.md](assessments/A05-python-pricing-and-feed-engine.md) |
| A06 | FastAPI recommendation service | [A06-fastapi-recommendation-service.md](assessments/A06-fastapi-recommendation-service.md) |
| A07 | Inventory reservation engine | [A07-inventory-reservation-engine.md](assessments/A07-inventory-reservation-engine.md) |
| A08 | Commerce third-party integrations | [A08-commerce-third-party-integrations.md](assessments/A08-commerce-third-party-integrations.md) |
| A09 | Docker marketplace environment | [A09-docker-marketplace-environment.md](assessments/A09-docker-marketplace-environment.md) |
| A10 | Git collaboration and reviews | [A10-git-collaboration-and-reviews.md](assessments/A10-git-collaboration-and-reviews.md) |
| A11 | Marketplace CI/CD | [A11-marketplace-ci-cd.md](assessments/A11-marketplace-ci-cd.md) |
| A12 | Commerce test suite | [A12-commerce-test-suite.md](assessments/A12-commerce-test-suite.md) |
| A13 | Marketplace API documentation | [A13-marketplace-api-documentation.md](assessments/A13-marketplace-api-documentation.md) |
| A14 | Marketplace deployment | [A14-marketplace-deployment.md](assessments/A14-marketplace-deployment.md) |
| A15 | Marketplace incident simulation | [A15-marketplace-incident-simulation.md](assessments/A15-marketplace-incident-simulation.md) |

## Capstone

Two customers buying the last item at once, and duplicate payment events: see the README section *The capstone*,
`apps/api/tests/api/capstone.test.ts`, the Playwright *capstone* test, `npm run capstone` (writes `evidence/capstone-*.json`) and
[inventory-engine.md](inventory-engine.md).

## Cross-cutting requirements

| Requirement | Where |
|---|---|
| Security | [security.md](security.md) |
| Reliability (timeouts, retries, duplicates, restarts, outages) | [integrations.md](integrations.md), [architecture.md](architecture.md#failure-behaviour-dependencies), outbox ADR-0004 |
| Performance (pagination, indexes, N+1, evidence) | [database.md](database.md#indexes-measured-query-patterns), INC-4 |
| Accessibility / usability | A01 |
| Maintainability | modules per domain, typed contracts (TS strict, Zod, Pydantic), lint/format in CI, migration discipline |
| Observability | request ids, JSON logs, `/health` `/ready` `/metrics`, operations dashboard |
| Data integrity | constraints, transactions, state machines, audit, backup/restore validation ([database.md](database.md)) |

## Submission package

| Item | Location |
|---|---|
| Repository with history | Git bundle / GitHub repository (see README) |
| Live application + API base URL | README (Render) |
| README (prerequisites, setup, migrations, seed, run, test, deploy) | [README.md](../README.md) |
| Architecture, ER, data-flow diagrams | [diagrams/](diagrams/) (`*.mmd` sources + PNG), embedded in architecture.md / database.md |
| OpenAPI + Postman | `apps/api/openapi.yaml`, `docs/api/marketsphere.postman_collection.json` |
| Test suites + reports | `apps/*/tests`, `services/*/tests`, `evidence/test-runs/` |
| Dockerfiles + Compose | `apps/*/Dockerfile`, `services/*/Dockerfile`, `docker-compose*.yml` |
| GitHub Actions + run evidence | `.github/workflows/`, Actions tab after push |
| Deployment, HTTPS, backup/restore evidence | [deployment.md](deployment.md), `evidence/backup-restore-drill.txt` |
| Demo + known limitations | [demo-script.md](demo-script.md), [limitations.md](limitations.md), `evidence/screenshots/` |
