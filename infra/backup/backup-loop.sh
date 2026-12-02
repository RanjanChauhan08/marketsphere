#!/bin/sh
# One backup at start, then every 24 hours.
set -eu
until pg_isready -q; do sleep 2; done
while true; do
  /bin/sh /scripts/backup.sh /backups || echo '{"event":"backup_failed"}'
  sleep 86400
done
