#!/bin/sh
# Encrypted PostgreSQL backup: pg_dump (custom format) | AES-256 (OpenSSL, PBKDF2) -> file + SHA-256.
# The key never sits in the environment: BACKUP_KEY_FILE points at a Docker secret (or a local file).
# Usage: PGHOST=... PGUSER=... PGDATABASE=... BACKUP_KEY_FILE=... ./backup.sh [/backups]
set -eu
DIR="${1:-/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
KEY_FILE="${BACKUP_KEY_FILE:?BACKUP_KEY_FILE must point at the encryption key}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DIR/marketsphere-$STAMP.dump.enc"
mkdir -p "$DIR"
umask 077
pg_dump --format=custom --compress=6 --no-owner \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY_FILE" -out "$FILE.partial"
mv "$FILE.partial" "$FILE"                      # never leave a half-written file named like a backup
sha256sum "$FILE" > "$FILE.sha256"
find "$DIR" -name 'marketsphere-*.dump.enc*' -mtime +"$RETENTION_DAYS" -delete
echo "{\"event\":\"backup_complete\",\"file\":\"$(basename "$FILE")\",\"bytes\":$(wc -c < "$FILE"),\"encrypted\":true}"
