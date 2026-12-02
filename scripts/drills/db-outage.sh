#!/bin/sh
# Incident drill: database outage. Needs a running stack.
#   API_URL      default http://localhost:4300
#   DB_STOP_CMD  default "docker compose stop db"      DB_START_CMD default "docker compose start db"
# Shows: /ready turns 503 and business endpoints fail safely (503 with a request id, no stack trace, nothing
# half-written), /health stays 200 (the process is not restarted in a loop), then automatic recovery.
set -u
API="${API_URL:-http://localhost:4300}"
STOP="${DB_STOP_CMD:-docker compose stop db}"
START="${DB_START_CMD:-docker compose start db}"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

TOKEN=$(curl -s "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d '{"email":"asha@marketsphere.test","password":"Password123!"}' | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')
say "before: /ready -> $(curl -s -o /dev/null -w '%{http_code}' "$API/ready")  $(curl -s "$API/ready")"
say "stopping the database: $STOP"; sh -c "$STOP" >/dev/null 2>&1
sleep 2
say "during: /health -> $(curl -s -o /dev/null -w '%{http_code}' "$API/health") (liveness unaffected)"
say "during: /ready  -> $(curl -s -w ' [%{http_code}]' "$API/ready")"
say "during: GET /api/v1/orders -> $(curl -s -w ' [%{http_code}]' -H "Authorization: Bearer $TOKEN" "$API/api/v1/orders?limit=1" | cut -c1-220)"
say "starting the database: $START"; sh -c "$START" >/dev/null 2>&1
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$API/ready")
  [ "$code" = "200" ] && break
  sleep 1
done
say "after: /ready -> $(curl -s -w ' [%{http_code}]' "$API/ready") after ${i}s"
say "after: GET /api/v1/orders -> $(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$API/api/v1/orders?limit=1") (the pool reconnects by itself)"
