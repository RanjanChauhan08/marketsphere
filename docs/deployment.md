# Deployment (Assessment 14)

Two supported targets. Both serve **HTTPS only** and keep PostgreSQL off the public internet; both run the same images.

## Environments

| | local | staging | production |
|---|---|---|---|
| how | `docker compose up` | `release.yml` on every tag (VM) | `deploy.yml`, manual, approval required (VM) |
| settings | `.env` | `config/environments/staging.env` | `config/environments/production.env` |
| secrets | `.env` (git-ignored) | `./secrets/*` Docker secrets | different `./secrets/*` |
| data | synthetic seed | synthetic | synthetic |
| on-screen MFA codes / demo account list | on | on | **off** |

## Option A — VM with Docker Compose (production-like)

1. Ubuntu 24.04 VM, firewall: 22 from the admin IP only, 80 and 443. Nothing else is reachable.
2. DNS: `A marketsphere.example.com → VM`. Certificate: `certbot certonly --webroot -w infra/nginx/acme -d <domain>`
   (renewal via the certbot timer; nginx reloads).
3. Secrets (mode 600, never committed):
   ```bash
   mkdir -p secrets && chmod 700 secrets
   for s in jwt_access_secret service_token_secret sandbox_api_key sandpay_webhook_secret sandship_webhook_secret postgres_password backup_key; do
     openssl rand -hex 32 > secrets/$s; done
   echo "postgres://marketsphere:$(cat secrets/postgres_password)@db:5432/marketsphere" > secrets/database_url
   echo "db:5432:*:marketsphere:$(cat secrets/postgres_password)" > secrets/pgpass && chmod 600 secrets/*
   cp config/environments/production.env.example config/environments/production.env   # DOMAIN, GHCR_OWNER, IMAGE_TAG
   ```
   Keep `backup_key` in a password manager as well — without it no backup can be restored.
4. `docker compose --env-file config/environments/production.env -f docker-compose.yml -f docker-compose.prod.yml up -d`

What the production overlay enforces:

| Control | How |
|---|---|
| HTTPS only | nginx: port 80 → 301 to https (except ACME), TLS 1.2/1.3, HSTS, CSP, X-Frame-Options DENY, nosniff, referrer policy |
| **CDN-style asset caching** | nginx `proxy_cache`: `/_next/static/*` (content-hashed) cached 30 days with `Cache-Control: public, max-age=31536000, immutable`; product images (`/api/bff/media/*`, content-addressed keys) cached 7 days; catalog JSON `max-age=15`; everything else `no-store`. `X-Cache-Status` shows HIT/MISS. Put Cloudflare (or any CDN) in front and it honours the same headers. |
| Private database | `db` and `redis` only on the `data` network (`internal: true`): no published ports, no route out |
| Least privilege | only nginx publishes ports; every app container runs as non-root; API, worker and Python services have read-only root filesystems; memory limits |
| Secret management | Docker secrets at `/run/secrets`, read via `NAME_FILE`; services refuse to start with weak/missing secrets |
| Not exposed | `/metrics` and the sandbox's `/_sandbox/*` controls return 404 at nginx |
| Signed releases | images signed with cosign; `deploy.yml` verifies before rollout |

## Option B — Render (managed HTTPS) — the live demo

`render.yaml` defines `marketsphere-web`, `marketsphere-api`, `marketsphere-engine`, `marketsphere-recommender` and
`marketsphere-sandbox` (Docker, free plan) with generated secrets and HTTPS on `*.onrender.com`.

- Database: the workspace's one free PostgreSQL (`worksphere-db`, private networking) hosts a **separate
  `marketsphere` database** that the API creates and migrates on first start. Credentials are injected by Render
  (`fromDatabase` → `SHARED_PG_*`), never copied by hand. On a paid plan add a dedicated database and use `DATABASE_URL`.
- No Redis on the free plan → `JOB_BACKEND=inline`: the API process relays the outbox and runs schedules itself.
- The sandbox only delivers webhooks to the API's own URL (`ALLOWED_WEBHOOK_PREFIXES`).
- Free-plan limits: services sleep after 15 minutes idle (first request ~1 minute), no persistent disk for the
  sandbox (uploaded images and provider state reset on restart), no managed backups on the free database — use
  `infra/backup/backup.sh` against the external URL.

Deploy: push to GitHub → Render Dashboard → **New → Blueprint** → choose the repository → **Apply**.

## Backups and restore validation

- `infra/backup/backup.sh`: `pg_dump -Fc | openssl aes-256-cbc -pbkdf2 -iter 200000` → atomic file + SHA-256;
  runs daily in the `backup` container (non-root, data network only, key from a Docker secret) and before every deploy.
  Retention `BACKUP_RETENTION_DAYS` (30 in production, 7 in staging).
- `infra/backup/restore.sh`: verifies the checksum, decrypts and restores into a **new** database (live data
  untouched), then checks integrity: stock never oversold, the movement ledger adds up to every stock level, no
  payment refunded beyond its amount.
- `infra/backup/restore-drill.sh`: takes a backup, proves it is not plaintext and that a wrong key fails, restores it,
  compares order/payment/ledger/audit counts and totals with the live database, confirms the restored audit trail is
  still append-only, and reports the elapsed time (RTO). RPO = time since the last backup (≤ 24 h).
  Evidence: `evidence/backup-restore-drill.txt`.

## Monitoring

- Health: `/health` (liveness) and `/ready` (PostgreSQL + Redis) on the API; `/health` on every Python service;
  Docker health checks restart unhealthy containers; Render health checks the same paths.
- Metrics (Prometheus, `/metrics`, internal): `http_request_duration_seconds`, `jobs_processed_total{queue,outcome}`,
  `marketsphere_checkouts_total{outcome}`, `marketsphere_reservations_total{outcome}`,
  `marketsphere_webhook_events_total{provider,outcome}`, `marketsphere_provider_calls_total{provider,outcome}`,
  `marketsphere_search_duration_seconds{cache}`, `marketsphere_notification_delivery_seconds`.
- Business health in the app: **Admin → Operations** (outbox backlog, active/overdue reservations, unpaid orders,
  pending refunds, failed webhooks, failed jobs, stale shipments, delayed emails, oversold rows).
- Suggested alerts: `/ready` failing 2 min; 5xx > 1 %; p95 latency > 1 s; `oversold_rows > 0` (page immediately);
  checkout `out_of_stock` ratio spike; failed webhooks > 0 for 10 min; `stale_shipments` > 10; pending refunds older
  than 30 min; search p95 > 300 ms; backup log missing `backup_complete` for 26 h. See the [runbook](operations/runbook.md).
- Logs: JSON on stdout with `requestId` on every line (nginx → web → API → providers); no bodies, card data or tokens.

## Evidence to capture after deploying

`curl -I https://<domain>/login` (HSTS), `curl -I https://<domain>/_next/static/<file>` twice (`X-Cache-Status: HIT`,
immutable), the certificate in the browser, `nmap -p 5432,6379 <host>` (closed), a backup log line, the restore drill.
