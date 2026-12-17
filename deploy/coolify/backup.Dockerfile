# Scheduled pg_dump with the backup/restore scripts built in.
FROM postgres:16-alpine
COPY deploy/backup/ /backup/
ENTRYPOINT ["/bin/sh", "/backup/backup.sh"]
