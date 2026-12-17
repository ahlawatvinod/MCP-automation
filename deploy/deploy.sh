#!/usr/bin/env bash
# Mikxx deploy / rollback for one server per environment.
#
#   deploy/deploy.sh preflight  <production|staging>   checks only, changes nothing
#   deploy/deploy.sh deploy     <production|staging>   backup → build → migrate → start → verify
#   deploy/deploy.sh rollback   <production|staging> [version]   start the previous image again
#   deploy/deploy.sh status     <production|staging>
#
# Images are tagged with the git commit (MIKXX_VERSION), so the previous version stays on the
# server and a rollback is a restart of older containers. Migrations are forward-only and
# additive; if a release must be undone together with its schema change, restore the
# pre-deploy dump that this script takes (deploy/backup/restore.sh) — see docs/DEPLOYMENT.md.
set -euo pipefail

CMD="${1:-}"
ENVIRONMENT="${2:-}"
cd "$(dirname "$0")/.."

case "$ENVIRONMENT" in production | staging) ;; *)
  echo "usage: deploy/deploy.sh <preflight|deploy|rollback|status> <production|staging> [version]" >&2
  exit 2
  ;;
esac

ENV_FILE=".env.$ENVIRONMENT"
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (copy .env.example, see deploy/env/README.md)" >&2; exit 1; }
# shellcheck disable=SC1090
set -a; . "./$ENV_FILE"; set +a
export MIKXX_ENV_FILE="$ENV_FILE"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-mikxx}"
FILES=(-f docker-compose.yml)
[ "$ENVIRONMENT" = staging ] && FILES+=(-f deploy/compose.staging.yml)
dc() { docker compose -p "$COMPOSE_PROJECT_NAME" --env-file "$ENV_FILE" "${FILES[@]}" "$@"; }
STATE_DIR=".deploy"
mkdir -p "$STATE_DIR"
CURRENT_FILE="$STATE_DIR/$ENVIRONMENT.current"
HISTORY_FILE="$STATE_DIR/$ENVIRONMENT.history"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$HISTORY_FILE"; }

preflight() {
  local fail=0
  command -v docker > /dev/null || { echo "FAIL docker not installed"; fail=1; }
  docker compose version > /dev/null 2>&1 || { echo "FAIL docker compose plugin missing"; fail=1; }
  for v in POSTGRES_SUPERUSER_PASSWORD MIKXX_DB_OWNER_PASSWORD MIKXX_DB_APP_PASSWORD REDIS_PASSWORD MIKXX_MASTER_KEY JWT_SECRET AUTOMATION_HOST MCP_HOST ACME_EMAIL PUBLIC_BASE_URL MCP_PUBLIC_URL; do
    [ -n "${!v:-}" ] || { echo "FAIL $v is empty in $ENV_FILE"; fail=1; }
  done
  [ "${#JWT_SECRET}" -ge 32 ] || { echo "FAIL JWT_SECRET shorter than 32 characters"; fail=1; }
  # OAuth tokens are bound to this exact URL; a mismatch makes every Claude connection fail.
  [ "${MCP_PUBLIC_URL:-}" = "https://${MCP_HOST:-}/mcp" ] || { echo "FAIL MCP_PUBLIC_URL must be https://${MCP_HOST:-<MCP_HOST>}/mcp"; fail=1; }
  [ "${PUBLIC_BASE_URL:-}" = "https://${AUTOMATION_HOST:-}" ] || { echo "FAIL PUBLIC_BASE_URL must be https://${AUTOMATION_HOST:-<AUTOMATION_HOST>} (the OAuth issuer)"; fail=1; }
  if [ "$ENVIRONMENT" = production ] && [ "${OUTBOUND_TRANSPORT:-dry_run}" != dry_run ] && [ ! -f "$STATE_DIR/live-approved" ]; then
    echo "FAIL OUTBOUND_TRANSPORT=${OUTBOUND_TRANSPORT} but live mode has not been approved ($STATE_DIR/live-approved missing)"
    fail=1
  fi
  for h in "$AUTOMATION_HOST" "$MCP_HOST"; do
    ips=$( (getent ahostsv4 "$h" 2> /dev/null || true) | awk '{print $1}' | sort -u | tr '\n' ' ')
    if [ -z "$ips" ]; then echo "WARN $h has no IPv4 A record yet (certificates and Claude need one)"; else echo "ok   $h -> $ips"; fi
  done
  for p in 80 443; do
    if ss -ltn 2> /dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"; then
      dc ps --services --filter status=running 2> /dev/null | grep -qx caddy && echo "ok   port $p used by this stack's caddy" || echo "WARN port $p is already in use by something else"
    else echo "ok   port $p free"; fi
  done
  dc config -q && echo "ok   compose config valid" || fail=1
  return $fail
}

wait_healthy() {
  local deadline=$((SECONDS + ${1:-240}))
  while [ $SECONDS -lt $deadline ]; do
    local bad
    bad=$(dc ps --format '{{.Service}} {{.Health}} {{.State}}' | awk '$1 ~ /^(api|worker|mcp|caddy)$/ && ($2 != "healthy" || $3 != "running") {print $1}')
    [ -z "$bad" ] && return 0
    sleep 5
  done
  echo "not healthy in time: $bad" >&2
  return 1
}

external_check() {
  local ok=0
  for url in "https://$AUTOMATION_HOST/healthz" "https://$MCP_HOST/healthz"; do
    if curl -fsS --max-time 10 "$url" > /dev/null; then echo "ok   $url"; else echo "FAIL $url"; ok=1; fi
  done
  return $ok
}

start_version() {
  MIKXX_VERSION="$1" dc up -d --remove-orphans
}

case "$CMD" in
  preflight)
    preflight
    ;;
  status)
    echo "current: $(cat "$CURRENT_FILE" 2> /dev/null || echo none)"
    dc ps
    ;;
  deploy)
    preflight || { echo "preflight failed; nothing changed" >&2; exit 1; }
    VERSION="$(git rev-parse --short=12 HEAD)"
    PREVIOUS="$(cat "$CURRENT_FILE" 2> /dev/null || true)"
    git diff --quiet || { echo "working tree has uncommitted changes; commit first so the image tag means something" >&2; exit 1; }
    log "deploy $ENVIRONMENT $VERSION (previous: ${PREVIOUS:-none})"
    if dc ps --services --filter status=running | grep -qx postgres; then
      log "pre-deploy backup"
      dc run --rm --no-deps --entrypoint /bin/sh backup /backup/backup.sh --once | tee -a "$HISTORY_FILE"
    fi
    MIKXX_VERSION="$VERSION" dc build
    if start_version "$VERSION" && wait_healthy 300 && external_check; then
      echo "$VERSION" > "$CURRENT_FILE"
      [ -n "$PREVIOUS" ] && echo "$PREVIOUS" > "$STATE_DIR/$ENVIRONMENT.previous"
      log "deploy ok $VERSION"
    else
      log "deploy FAILED $VERSION"
      if [ -n "$PREVIOUS" ]; then
        log "rolling back to $PREVIOUS"
        start_version "$PREVIOUS" && wait_healthy 240 && log "rollback ok $PREVIOUS" || log "rollback FAILED: see docs/DEPLOYMENT.md (restore the pre-deploy dump)"
      fi
      exit 1
    fi
    ;;
  rollback)
    TARGET="${3:-$(cat "$STATE_DIR/$ENVIRONMENT.previous" 2> /dev/null || true)}"
    [ -n "$TARGET" ] || { echo "no previous version recorded; pass one: deploy/deploy.sh rollback $ENVIRONMENT <version>" >&2; exit 1; }
    docker image inspect "mikxx/app:$TARGET" > /dev/null 2>&1 || { echo "image mikxx/app:$TARGET is not on this server" >&2; exit 1; }
    log "rollback $ENVIRONMENT to $TARGET"
    start_version "$TARGET"
    wait_healthy 240
    cp "$CURRENT_FILE" "$STATE_DIR/$ENVIRONMENT.previous" 2> /dev/null || true
    echo "$TARGET" > "$CURRENT_FILE"
    log "rollback ok $TARGET"
    ;;
  *)
    echo "unknown command: $CMD" >&2
    exit 2
    ;;
esac
