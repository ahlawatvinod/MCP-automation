#!/bin/sh
# Restore a dump into the running stack's database. DESTRUCTIVE: replaces current data.
# Run from the repository root on the server:
#   deploy/backup/restore.sh backups/mikxx-20261217T023000Z.dump
# Stops the app services, restores with the owner role, runs migrations, starts everything.
set -eu
FILE="${1:?usage: restore.sh <dump file>}"
[ -f "$FILE" ] || { echo "no such file: $FILE" >&2; exit 1; }
PROJECT="${COMPOSE_PROJECT_NAME:-mikxx}"
DC="docker compose -p $PROJECT ${COMPOSE_FILES:-}"
printf 'Restore %s into project %s? This replaces the current database. Type the project name: ' "$FILE" "$PROJECT"
read -r answer
[ "$answer" = "$PROJECT" ] || { echo "aborted"; exit 1; }
$DC stop api worker mcp monitor caddy
$DC exec -T postgres sh -c 'pg_restore --clean --if-exists --no-owner --role=mikxx_owner -U postgres -d mikxx' < "$FILE"
$DC run --rm migrate
$DC up -d
echo "restored $FILE"
