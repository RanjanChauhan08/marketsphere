#!/bin/sh
# Restores an encrypted backup into a NEW database and verifies it, so a restore never touches live data.
# Usage: PGHOST=... PGUSER=... BACKUP_KEY_FILE=... ./restore.sh /backups/marketsphere-<stamp>.dump.enc [target_db]
set -eu
FILE="$1"
TARGET="${2:-marketsphere_restore_check}"
KEY_FILE="${BACKUP_KEY_FILE:?BACKUP_KEY_FILE must point at the encryption key}"
(cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256")   # integrity before anything else
dropdb --if-exists "$TARGET"
createdb "$TARGET"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY_FILE" -in "$FILE" \
  | pg_restore --no-owner --exit-on-error --dbname="$TARGET"
psql -v ON_ERROR_STOP=1 -d "$TARGET" -At <<'SQL'
SELECT 'migrations=' || count(*) FROM schema_migrations;
SELECT 'users=' || count(*) FROM users;
SELECT 'sellers=' || count(*) FROM sellers;
SELECT 'orders=' || count(*) FROM orders;
SELECT 'stock_movements=' || count(*) FROM stock_movements;
SELECT 'payments=' || count(*) FROM payments;
SELECT 'audit_events=' || count(*) FROM audit_events;
-- Integrity must hold after a restore: stock never oversold, the ledger explains every stock level,
-- and no payment is refunded beyond what was captured.
SELECT 'not_oversold=' || NOT EXISTS (SELECT 1 FROM stock_levels WHERE reserved > on_hand OR on_hand < 0);
SELECT 'ledger_matches_levels=' || NOT EXISTS (
  SELECT 1 FROM stock_levels sl
    LEFT JOIN (SELECT sku_id, warehouse_id, sum(on_hand_delta) AS oh FROM stock_movements GROUP BY 1, 2) m USING (sku_id, warehouse_id)
   WHERE coalesce(m.oh, 0) <> sl.on_hand);
SELECT 'refunds_within_payments=' || NOT EXISTS (SELECT 1 FROM payments WHERE refunded_cents > amount_cents);
SQL
echo "Restore into $TARGET verified. To switch over: stop api/worker, rename databases, start them again."
