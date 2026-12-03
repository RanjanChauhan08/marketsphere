# A14 — Marketplace deployment

**Built.** Production VM topology (nginx TLS/HSTS/CSP, **CDN-style caching** of immutable assets and images, private
database network, Docker secrets, read-only non-root containers), separate test/staging/production configuration,
encrypted daily backups + verified restore drill, health checks and Prometheus metrics with alert rules; Render
blueprint for the live demo (HTTPS, private database, generated secrets).

**Where.** `docker-compose.prod.yml`, `infra/nginx/nginx.conf`, `infra/backup/*`, `render.yaml`,
`config/environments/`, [deployment.md](../deployment.md), [runbook](../operations/runbook.md).
**Evidence.** `evidence/backup-restore-drill.txt`, live URL (README), HTTPS headers.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
