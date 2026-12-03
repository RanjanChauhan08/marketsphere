# A09 — Docker marketplace environment

**Built.** Dockerfiles for web, API (+ worker, migrate, seed), engine, recommender and sandbox (multi-stage, non-root,
health checks); `docker-compose.yml` with **PostgreSQL, Redis, worker, Mailpit**, two networks (`edge`, `data`),
named volumes (`db-data`, `redis-data`, `sandbox-data`), health-gated start order (migrate → seed → api/worker → web);
`docker-compose.prod.yml` (GHCR images, Docker secrets, read-only containers, internal data network, nginx TLS +
caching, encrypted backups).

**Where.** `apps/*/Dockerfile`, `services/*/Dockerfile`, `docker-compose*.yml`, `.env.example`, `infra/`.
**Run.** `cp .env.example .env` → `docker compose up --build`. CI validates both compose files and scans every image.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
