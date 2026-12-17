# Deployment runbook

On the existing Coolify server (no Caddy, Coolify's proxy handles HTTPS): **docs/COOLIFY.md**.
This file covers a dedicated server with the bundled Caddy.

Two environments, one Linux server each (4 vCPU / 8 GB RAM / 80 GB SSD per server is enough to
start; staging can be smaller), Docker Engine 24+ with the Compose plugin, ports 80/443 open.

| | production | staging |
|---|---|---|
| Dashboard, REST API, OAuth, webhooks | `automation.mikxx.com` | `automation-staging.mikxx.com` |
| MCP endpoint for Claude | `mcp.mikxx.com/mcp` | `mcp-staging.mikxx.com/mcp` |
| Outbound transport | `dry_run` until live mode is approved | always `dry_run` (forced) |
| Env file | `.env.production` | `.env.staging` |

The hostnames are proposals until the owner confirms the domain and creates DNS records
(DECISIONS-PENDING). All values per environment: `deploy/env/README.md`.

## 1. DNS
For each environment create an **A record** (public IPv4) for both hostnames pointing at that
environment's server. Claude's servers cannot reach IPv6-only or private addresses, and Caddy
needs the records to obtain certificates. `deploy/deploy.sh preflight` checks them.
The `mikxx.com` zone is on Cloudflare: set these records to **DNS only** (grey cloud). Caddy
needs direct connections for certificates, and Cloudflare's proxy cuts requests at 100 s, while
MCP tool calls may run up to 250 s. Exact records and server size for staging: docs/STAGING.md.

## 2. Configure
```bash
git clone <your repo> mikxx && cd mikxx
```
```bash
cp .env.example .env.staging
```
Fill every empty value (`openssl rand -base64 32` for secrets). Never reuse a production
secret in staging. Store `MIKXX_MASTER_KEY` in your password manager: without it, stored
credentials cannot be decrypted. While testing DNS, set
`ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory` to avoid Let's Encrypt rate
limits, then remove it.

## 3. Preflight and deploy
```bash
deploy/deploy.sh preflight staging
```
Checks Docker, required variables, secret lengths, DNS A records, free ports 80/443, the
compose file, and refuses `OUTBOUND_TRANSPORT` other than `dry_run` in production unless live
mode was approved (`.deploy/live-approved`, written only after the two-superadmin approval).
```bash
deploy/deploy.sh deploy staging
```
Requires a clean git tree. Steps: pre-deploy database backup → build images tagged with the
git commit → `migrate` → start → wait for every health check (api, worker, mcp, caddy) →
external HTTPS checks of `/healthz` on both hosts. On any failure it rolls back to the previous
version automatically. History: `.deploy/<env>.history`.

Production is the same command with `production`.

After the first superadmin exists (§6), run the end-to-end check (Claude's OAuth sequence, all
MCP tools listed, every read-only tool called, scope and revocation checks; nothing is sent):
```bash
AUTOMATION_URL=https://automation-staging.mikxx.com MCP_URL=https://mcp-staging.mikxx.com/mcp SMOKE_EMAIL=<email> SMOKE_PASSWORD=<password> SMOKE_BRAND_SLUG=mikxx npm run staging:smoke
```

## 4. Services, health checks and limits

| Service | Health check | Memory / CPU (prod default) |
|---|---|---|
| postgres | `pg_isready` | 2 GB / 1.5 (`POSTGRES_MEM`, `POSTGRES_CPUS`) |
| redis | `redis-cli ping` (maxmemory 384 MB, noeviction) | 512 MB |
| migrate | one-shot, must exit 0 | — |
| api | `GET /readyz` (database reachable) | 768 MB / 1 (`API_MEM`, `API_CPUS`) |
| worker | heartbeat in Redis no older than 90 s | 768 MB / 1 (`WORKER_MEM`, `WORKER_CPUS`) |
| mcp | `GET /healthz` | 384 MB |
| caddy | admin endpoint | 256 MB |
| backup | writes `last-success` | 512 MB |
| monitor | — (it is the alerting) | 256 MB |

Every container logs JSON with rotation (10 MB × 5). Caddy's access log drops
`Authorization`, `Cookie` and signature headers and redacts `code`, `access_token` and
`hub.verify_token` query values. Limits are env variables; the staging overlay lowers them.

## 5. HTTPS and reverse proxy (`deploy/Caddyfile`)
- Automatic certificates; HSTS, `nosniff`, strict referrer and permissions policies.
- `AUTOMATION_HOST`: `/v1`, `/oauth`, OAuth metadata (`/.well-known/oauth-authorization-server`,
  `/.well-known/openid-configuration`), `/webhooks`, `/healthz`, `/readyz`, `/docs` go to the
  API (2 MB body limit); everything else is the dashboard with a strict CSP and no framing.
- `MCP_HOST`: everything goes to the MCP server (1 MB body limit, 250 s timeouts for long tool
  calls). It also serves the protected-resource metadata Claude reads before OAuth.

## 6. First superadmin and pilot brand
```bash
docker compose -p mikxx-staging --env-file .env.staging -f docker-compose.yml -f deploy/compose.staging.yml run --rm \
  -e SEED_ADMIN_EMAIL=you@example.com -e SEED_ADMIN_PASSWORD='a long passphrase' \
  -e SEED_BRAND_SLUG=mikxx -e SEED_BRAND_NAME=Mikxx -e SEED_BRAND_URL=https://mikxx.com \
  -e DATABASE_OWNER_URL="postgres://mikxx_owner:${MIKXX_DB_OWNER_PASSWORD}@postgres:5432/mikxx" \
  migrate node --import tsx scripts/seed.ts
```
Sign in at `https://automation-staging.mikxx.com`, open **Setup** and follow
docs/SETUP-WIZARD.md (second superadmin, Meta, WhatsApp, Anthropic, webhooks, consent, ad
limits). Then docs/PILOT-AND-ROLLOUT.md.

## 7. Workflows (built-in engine)
The `worker` container runs the built-in engine (`workflows/engine`): cron schedules in each
brand's timezone, event-driven starts, and resumes after approvals or timers. Every step calls
the API in-process as a short-lived engine principal, so the same consent, window, template,
budget, isolation and approval rules apply as for any other client.

1. Register the catalog: dashboard → Workflows → Sync (or `POST /v1/admin/workflows/sync`).
2. Every workflow starts disabled. Enabling is approval-gated (`workflow.enable`).
3. Status of each workflow (implementation, automated test, live verification):
   docs/WORKFLOW-STATUS.md.

Pause all automation: `ENGINE_ENABLED=false` on the worker and restart it, or Admin → pause
outbound (sends stop; runs that try to send end `blocked`).

## 8. Connect Claude
See docs/CLAUDE-CONNECTOR.md. In short: claude.ai custom connector URL
`https://mcp.mikxx.com/mcp` — OAuth (per-user, brand-scoped, revocable) or a brand API key
sent as `Authorization: Bearer mkx_mcp_…` (shared by everyone in the Claude organization).

## 9. Meta, WhatsApp and Anthropic
Connect through the **Setup** page (docs/SETUP-WIZARD.md, docs/META.md, docs/WHATSAPP.md,
docs/ANTHROPIC.md). Webhook URL for the Meta app: `https://automation.mikxx.com/webhooks/meta`
(verify token from the setup wizard). Run the live verification suite on staging with
authorized test credentials only:
```bash
docker compose -p mikxx-staging --env-file .env.staging run --rm migrate node --import tsx scripts/verify-integrations.ts
```
It sends one message to your own test number only when `VERIFY_ALLOW_SEND=yes`.

## 10. Going live (two-person rule)
1. Each brand integration: `sandbox` → real tests → request `live` (needs `sandbox_verified`
   and superadmin approvals).
2. Platform live mode requested in the dashboard; a second superadmin approves. Then on the
   production server: `touch .deploy/live-approved`, set `OUTBOUND_TRANSPORT=meta` in
   `.env.production`, and `deploy/deploy.sh deploy production`.

Emergency stop: Admin → pause outbound (immediate, no approval needed).

## 11. Backups and restore
The `backup` service dumps the database (`pg_dump -Fc`) every `BACKUP_INTERVAL_HOURS` (24),
verifies each dump with `pg_restore --list`, keeps `BACKUP_RETENTION_DAYS` (14; staging 7) in
`BACKUP_DIR`, and records `last-success` / `last-failure` (status only; dumps are readable by root only). Every deploy also takes a
dump first. Copy `BACKUP_DIR` off the server (e.g. nightly rsync to other storage); the backup
location is an owner decision.

Restore (destructive, asks you to type the project name):
```bash
COMPOSE_PROJECT_NAME=mikxx COMPOSE_FILES="--env-file .env.production -f docker-compose.yml" deploy/backup/restore.sh backups/mikxx-<timestamp>.dump
```
Test a restore on staging every month.

## 12. Monitoring and alerts
The `monitor` service checks every minute: API readiness and database, MCP health, worker
heartbeat, queue backlog and failed jobs, and backup age. It posts to `ALERT_WEBHOOK_URL`
(HTTPS, JSON `{"text": …}` — Slack/Teams-compatible incoming webhook) only when a check changes
level, plus a 10-minute summary in its log. Leave the URL empty to log only.

## 13. Rollback
```bash
deploy/deploy.sh rollback production
```
Restarts the previous image (or a named version: `deploy/deploy.sh rollback production <sha>`;
`deploy/deploy.sh status production` lists them). Migrations are forward-only and additive, so
older code runs on the newer schema. If a release must be undone together with its data
changes, restore the pre-deploy dump from §11.

## 14. Updates and rotation
- Updates: `git pull && deploy/deploy.sh deploy <env>`. Migrations are checksummed and refuse
  edited history.
- Logs: `docker compose -p <project> logs -f api worker`. Tokens and signatures are redacted.
- Rotation: store a new credential with the same label in Setup; rotate `JWT_SECRET` to force
  sign-out; revoke API keys and OAuth grants under Connections.
