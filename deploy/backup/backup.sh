#!/bin/sh
# Periodic PostgreSQL backup for the compose "backup" service (postgres:16-alpine image).
# Writes /backups/mikxx-<UTC timestamp>.dump (pg_dump custom format), checks it with
# pg_restore --list, deletes dumps older than BACKUP_RETENTION_DAYS and records the last
# success in /backups/last-success (read by the monitor). Credentials come from PG* env vars.
set -eu
INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-24}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
DIR=/backups
umask 077

run_once() {
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  tmp="$DIR/.mikxx-$ts.dump.partial"
  out="$DIR/mikxx-$ts.dump"
  if pg_dump --format=custom --compress=6 --no-owner --file="$tmp" && pg_restore --list "$tmp" > /dev/null; then
    mv "$tmp" "$out"
    size=$(wc -c < "$out")
    echo "{\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"file\":\"$(basename "$out")\",\"bytes\":$size}" > "$DIR/last-success"
    # Status files hold no data; the monitor (unprivileged) must read them. Dumps stay 0600.
    chmod 644 "$DIR/last-success"
    echo "backup ok: $(basename "$out") ($size bytes)"
    find "$DIR" -maxdepth 1 -name 'mikxx-*.dump' -mtime +"$RETENTION_DAYS" -print -delete | sed 's/^/pruned: /'
  else
    rm -f "$tmp"
    echo "{\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"error\":\"pg_dump or verification failed\"}" > "$DIR/last-failure"
    chmod 644 "$DIR/last-failure"
    echo "backup FAILED" >&2
    return 1
  fi
}

# --once (pre-deploy): a failed dump exits non-zero so the deploy stops.
if [ "${1:-}" = "--once" ]; then run_once; exit $?; fi
while true; do
  run_once || true
  sleep $((INTERVAL_HOURS * 3600))
done
