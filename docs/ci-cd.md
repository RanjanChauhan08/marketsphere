# CI/CD (Assessment 11)

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | every push to `main`/`release/**`/`hotfix/**`, every PR | **api**: ESLint, Prettier, `tsc`, OpenAPI drift check, Vitest + Supertest with coverage against real PostgreSQL + Redis + the 3 Python services, build · **web**: ESLint, Prettier, `tsc`, Vitest/RTL/route tests with coverage · **python** (matrix: engine, recommender, sandbox): Ruff lint + format, pytest + coverage, benchmarks · **migrations**: fresh apply, re-run is a no-op, seed, released migrations immutable · **contract**: Redocly lint of `openapi.yaml`, Postman collection regenerated and diffed · **e2e**: Playwright on the full stack (desktop + mobile) and evidence screenshots · **security**: gitleaks (full history), `npm audit --omit=dev` (high+), `pip-audit`, Trivy filesystem/config/secret scan · **images**: build all 5 images, Trivy image scan (high/critical fail), non-root check, both compose files validated |
| `sensitive-review.yml` | PR opened/updated, reviews | review gate for money / stock / access / schema changes |
| `commitlint.yml` | PRs | Conventional Commits |
| `release.yml` | tag `vX.Y.Z` | build + push versioned images (`api`, `web`, `engine`, `recommender`, `sandbox`) to **GHCR** with SBOM + provenance, **cosign keyless signing**, GitHub release notes, then deploy to **staging** |
| `deploy.yml` | called by release (staging) · manual `workflow_dispatch` (production) | verify every image signature → **production waits for the `production` environment's required reviewers** → encrypted backup → `migrate` → roll out → `/ready` health gate → **automatic rollback** to the previous tag if unhealthy → smoke test over HTTPS (HSTS header, anonymous catalog search, OpenAPI served, `/metrics` and `/_sandbox/*` not exposed) |
| Dependabot | weekly/monthly | npm (api, web), pip (3 services), Docker base images, GitHub Actions |

## Environments without committed secrets

| | test (CI) | staging | production |
|---|---|---|---|
| non-secret settings | `config/environments/test.env.example` | `staging.env.example` → `staging.env` on the host | `production.env.example` → `production.env` |
| secrets | throwaway values in the workflow | `./secrets/*` files (Docker secrets) | different `./secrets/*` files; GitHub environment secrets for SSH |
| demo helpers (on-screen OTP, demo accounts) | on | on | **off** |
| deploy | — | automatic on tag | manual + approval |

The same signed image digest runs in staging and production; only configuration differs.

## Rollback

`deploy.yml` with `image_tag=<previous version>` (or the automatic rollback when `/ready` fails after rollout).
Migrations are additive, so the previous version runs on the newer schema. A backup is taken before every migration;
`infra/backup/restore.sh` restores into a new database if data must be rolled back.

## Evidence

- Local runs of every suite: `evidence/test-runs/*.txt` (API, drills, web, E2E, engine, recommender, sandbox).
- GitHub Actions: after pushing, the *CI* run for the commit shows every job; tags show *Release* and *Deploy*.
