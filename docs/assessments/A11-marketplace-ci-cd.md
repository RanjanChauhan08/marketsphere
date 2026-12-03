# A11 — Marketplace CI/CD

**Built.** `ci.yml`: API/web/Python tests with coverage, lint/format/types, OpenAPI + Postman drift, migration checks,
Playwright E2E, gitleaks, npm audit, pip-audit, Trivy fs + image scans, image builds, compose validation.
`release.yml`: GHCR push with SBOM/provenance and cosign signing → staging. `deploy.yml`: signature verification,
**production approval**, backup, migrate, health gate, **automatic rollback**, HTTPS smoke test. Environments without
committed secrets.

**Where.** `.github/workflows/*`, `config/environments/*.example`. Details: [ci-cd.md](../ci-cd.md).

Back to the [assessment index](../assessments.md) · [README](../../README.md)
