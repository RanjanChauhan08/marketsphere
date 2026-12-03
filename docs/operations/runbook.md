# Runbook

## Severities and response

| Sev | Examples | Response |
|---|---|---|
| SEV1 | oversold stock, customers double-charged or charged for cancelled orders, refunds above payment, data exposed across sellers | page on-call immediately; incident commander; status update every 30 min; post-mortem within 2 working days |
| SEV2 | wrong stock/prices shown, checkout failing for some customers, webhooks failing > 15 min | respond within 30 min; post-mortem |
| SEV3 | slow search, delayed emails, stale tracking | next working hour |

Every incident gets an issue from the *Incident* template; the post-mortem goes to `docs/incidents/`.

## First five minutes

1. `GET /ready` and `/health` on the API; container status (`docker compose ps`) or Render events.
2. **Admin → Operations**: outbox backlog, active/overdue reservations, unpaid orders, pending refunds, failed
   webhooks, failed jobs, stale shipments, delayed emails, **oversold rows**.
3. Logs: filter by `requestId` from the user's error message (every error response carries it).
4. Metrics: 5xx rate, p95 latency, `marketsphere_checkouts_total{outcome}`, `marketsphere_webhook_events_total{outcome}`.

## Playbooks

| Symptom | Check | Action |
|---|---|---|
| `oversold_rows > 0` | `SELECT * FROM stock_levels WHERE reserved > on_hand` (should be impossible: CHECK) | freeze the SKU (deactivate), compare with `stock_movements` sums, contact affected customers, see INC-1 |
| customers say "in stock, then out of stock" | `x-cache` header on search; catalog version in Redis | `redis-cli INCR catalog:version` invalidates every cached search; see INC-2 |
| charged but order cancelled / unpaid | payment row status vs SandPay intent | run the expiry/reconcile job (restart worker or wait 60 s); late payments auto-refund; see INC-3 |
| slow search | search latency histogram; `EXPLAIN ANALYZE` | check `ANALYZE` ran after bulk imports; confirm migration 007 applied; see INC-4 |
| tracking stuck | `stale_shipments`; sandbox delivery log | wait for/force `reconcile-shipments`; see INC-5 |
| webhook `failed` rows | *Operations → Provider webhooks* error column | fix the cause, then **Reprocess** (idempotent) |
| failed jobs | *Operations → Failed background jobs* | fix the cause, then **Retry** (processors are idempotent) |
| pending refunds > 30 min | refunds `pending`; SandPay `refunds_down`? | `retry-refunds` resends with the same key every 5 min |
| database down | `/ready` 503 | API keeps answering 503 with request ids; no partial writes; recovers automatically when the pool reconnects |
| engine down | checkout 503 `PROVIDER_UNAVAILABLE` | nothing was reserved; restart engine; feeds stay queued and are retried |
| recommender down | product pages show "Popular in …" | no action needed for customers; restart service; model rebuilds within 15 min |

## Useful commands

```bash
docker compose logs -f api worker | grep <requestId>
docker compose exec db psql -U marketsphere -c "SELECT outcome, count(*) FROM webhook_events GROUP BY 1"
docker compose exec db psql -U marketsphere -c "SELECT status, count(*) FROM reservations GROUP BY 1"
curl -s -H "X-Sandbox-Key: $SANDBOX_API_KEY" localhost:8330/_sandbox/deliveries?limit=20 | jq
curl -s -X POST -H "X-Sandbox-Key: $SANDBOX_API_KEY" -H 'content-type: application/json' localhost:8330/_sandbox/faults -d '{"webhooks_drop":false}'
./infra/backup/backup.sh ./backups            # ad-hoc encrypted backup
./infra/backup/restore-drill.sh ./backups     # verify restore
```

## Rollback

Application: run *Deploy* with the previous tag (images are signed and kept in GHCR). Database: migrations are
additive, so the previous version runs on the new schema; to undo data damage restore the pre-deploy backup into a
new database and switch over (see deployment.md).
