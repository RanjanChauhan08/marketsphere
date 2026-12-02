# Backup runner: pg_dump + OpenSSL encryption. Runs as a non-root user; only joins the internal data network.
FROM postgres:16-alpine
RUN apk add --no-cache openssl && adduser -D -u 10002 backup
COPY backup.sh backup-loop.sh restore.sh restore-drill.sh /scripts/
USER backup
ENTRYPOINT ["/bin/sh", "/scripts/backup-loop.sh"]
