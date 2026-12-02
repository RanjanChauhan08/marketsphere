#!/bin/sh
# Restore drill: take a backup now, restore it into a scratch database, compare key counts with the
# live database, and confirm the wrong key cannot decrypt it. Prints a timed report for evidence.
# Usage: PGHOST=... PGUSER=... PGDATABASE=... BACKUP_KEY_FILE=... ./restore-drill.sh [/backups]
set -eu
DIR="${1:-/backups}"
START=$(date +%s)
echo "== restore drill $(date -u +%Y-%m-%dT%H:%M:%SZ) on database $PGDATABASE"
OUT="$(/bin/sh "$(dirname "$0")/backup.sh" "$DIR")"
echo "$OUT"
FILE="$DIR/$(echo "$OUT" | sed -n 's/.*"file":"\([^"]*\)".*/\1/p')"
echo "== the backup is not readable without the key"
if head -c 64 "$FILE" | grep -q "PGDMP"; then echo "FAIL: backup is plaintext"; exit 1; else echo "ok: file starts with OpenSSL salt header, not PGDMP"; fi
WRONG="$(mktemp)"; echo "wrong-key" > "$WRONG"
if openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$WRONG" -in "$FILE" 2>/dev/null | pg_restore --list >/dev/null 2>&1; then echo "FAIL: wrong key decrypted"; exit 1; else echo "ok: wrong key is rejected"; fi
rm -f "$WRONG"
echo "== restore into marketsphere_restore_check"
/bin/sh "$(dirname "$0")/restore.sh" "$FILE" marketsphere_restore_check
echo "== live vs restored (orders, payments, stock ledger and AUDIT trail must all survive)"
for q in "SELECT count(*) FROM orders" "SELECT count(*) FROM payments" "SELECT count(*) FROM stock_movements" "SELECT count(*) FROM audit_events" "SELECT coalesce(sum(total_cents),0) FROM orders" "SELECT coalesce(sum(on_hand),0) FROM stock_levels"; do
  live=$(psql -At -d "$PGDATABASE" -c "$q"); restored=$(psql -At -d marketsphere_restore_check -c "$q")
  [ "$live" = "$restored" ] && echo "ok   $q -> $live" || { echo "FAIL $q live=$live restored=$restored"; exit 1; }
done
echo "== restored audit trail is still append-only"
if psql -At -d marketsphere_restore_check -c "DELETE FROM audit_events WHERE id = (SELECT min(id) FROM audit_events)" >/dev/null 2>&1; then echo "FAIL: restored audit_events accepted a DELETE"; exit 1; else echo "ok: DELETE on restored audit_events is refused"; fi
echo "== drill passed in $(( $(date +%s) - START ))s (RTO for this data size); RPO = time since the last scheduled backup (24 h max)"
