# Staging: status and what the owner needs to arrange

> **Current plan (2026-12-17): deploy on the existing Coolify server — see docs/COOLIFY.md.**
> This file covers the dedicated-server option and its rehearsal evidence.
> Counts below (45 checks, 44 tools) are from that rehearsal. The current release has 52 tools,
> so the smoke run now has 49 checks (docs/COOLIFY.md §5–§6).

Status on 2026-12-17: **not deployed to a server.** The full staging stack, built from a fresh
GitHub clone of commit `0aff9ba`, passed a rehearsal inside the build container with the real
staging hostnames (§5). No staging server exists yet, and both hostnames still have no DNS
records (rechecked 2026-12-17). There is no working public dashboard or connector URL until
§1–§4 are done.

The URL to add in Claude once they are done: **`https://mcp-staging.mikxx.com/mcp`**.

## 1. DNS (checked 2026-12-17 via public DNS)

| Name | Result |
|---|---|
| `automation-staging.mikxx.com` | NXDOMAIN (no record) |
| `mcp-staging.mikxx.com` | NXDOMAIN (no record) |
| `automation.mikxx.com`, `mcp.mikxx.com` (production) | NXDOMAIN (not needed yet) |
| `mikxx.com` zone | Cloudflare DNS (`lamar.ns.cloudflare.com`, `maya.ns.cloudflare.com`), no CAA records |
| `app.mikxx.com` (Mikxx Forms) | exists, Cloudflare-proxied; **leave unchanged** |

Records to create in the Cloudflare dashboard for `mikxx.com` (replace `<STAGING_IPV4>` with the
server's public IPv4 address):

| Type | Name | Content | Proxy status | TTL |
|---|---|---|---|---|
| A | `automation-staging` | `<STAGING_IPV4>` | **DNS only** (grey cloud) | Auto |
| A | `mcp-staging` | `<STAGING_IPV4>` | **DNS only** (grey cloud) | Auto |

Optional, limits certificate issuance for these two names only (does not touch other names):

| Type | Name | Tag | CA domain |
|---|---|---|---|
| CAA | `automation-staging` | issue | `letsencrypt.org` |
| CAA | `mcp-staging` | issue | `letsencrypt.org` |

Why **DNS only**: Caddy on the server obtains its own Let's Encrypt certificates and needs
direct connections on ports 80/443. Also, Cloudflare's proxy closes a request after 100
seconds, but MCP tool calls may run for up to 250 seconds and use streaming responses.
No AAAA record is needed. Claude's servers need the IPv4 address.

## 2. Server requirements

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04/24.04 LTS or Debian 12, x86_64 (arm64 also works) |
| Size | minimum 2 vCPU, 4 GB RAM, 40 GB SSD; staging limits total ~4 GB (measured use at idle ~400 MB) |
| Network | static public IPv4; inbound TCP 80 and 443 open to the internet (Let's Encrypt and Claude must reach it); SSH (22) restricted to your IP |
| Outbound | HTTPS to Let's Encrypt, Docker registries, npm; later `graph.facebook.com` and `api.anthropic.com` |
| Software | Docker Engine 24+ with the Compose plugin, git |
| Nothing else on 80/443 | Caddy in the stack terminates TLS itself |
| Separate from production | own server, own `.env.staging` secrets, own database |
| Off-server backups (recommended) | any S3-compatible bucket or a mounted disk for `BACKUP_*` |

Any provider works (e.g. a 4 GB droplet/instance/VPS).

## 3. Deploy (on the server, about 15 minutes)
```bash
git clone https://github.com/ahlawatvinod/mcp-automation.git mikxx && cd mikxx
```
Create `.env.staging` from `.env.example` with the staging values in `deploy/env/README.md`
(fresh random secrets: `openssl rand -base64 32` for `MIKXX_MASTER_KEY`, `openssl rand -hex 32`
for `JWT_SECRET` and the passwords). Set `ACME_EMAIL` to an address you read. Then:
```bash
deploy/deploy.sh preflight staging
```
```bash
deploy/deploy.sh deploy staging
```
Create the first superadmin and the Mikxx brand (docs/DEPLOYMENT.md §6), sign in at
`https://automation-staging.mikxx.com`, and register the workflow catalog
(Workflows → Sync; every workflow stays disabled).

## 4. Verify (same check as the rehearsal)
```bash
AUTOMATION_URL=https://automation-staging.mikxx.com MCP_URL=https://mcp-staging.mikxx.com/mcp SMOKE_EMAIL=<superadmin email> SMOKE_PASSWORD=<password> SMOKE_BRAND_SLUG=mikxx MIKXX_WRITE_REPORTS=1 npm run staging:smoke
```
It runs Claude's whole sequence (401 challenge, resource and authorization-server metadata,
dynamic client registration with the claude.ai callback, consent, PKCE token exchange), lists
the MCP tools (expects 44), calls every read-only tool, checks that a `brand.read`-only token is
refused other tools, rotates and revokes tokens. It calls no tool that writes or sends.

Then in Claude: Settings → Connectors → Add custom connector → `https://mcp-staging.mikxx.com/mcp`
→ sign in → choose the Mikxx brand and the scopes to grant (docs/CLAUDE-CONNECTOR.md).

## 5. Rehearsal evidence (build container, 2026-12-17)

Second run, from a fresh clone of `https://github.com/ahlawatvinod/mcp-automation` at
`0aff9ba` (images `mikxx/app` and `mikxx/edge` tagged `0aff9baccd78`, empty volumes):

| Check | Result |
|---|---|
| Build host | 4 vCPU, 15 GB RAM, 57 GB free disk, Docker 29.9 + Compose 5.7 |
| `deploy/deploy.sh preflight staging` | pass (DNS resolved only through a local hosts-file mapping, not public DNS) |
| Containers | postgres, redis, api, worker, mcp, caddy healthy; migrate exited 0; backup and monitor running |
| Database migrations | 11 applied (0001–0011) |
| `npm run staging:smoke` | **45/45 checks passed**: OAuth (DCR, consent, PKCE, refresh rotation, revocation), 44 MCP tools listed, 21 read-only tools called, `brand.read`-only token refused other tools |
| Workflows registered | 136 (all disabled) |
| CRM via REST | contact created → stage `qualified` → activity added → pipeline shows 1 qualified |
| Redis | `PONG`, 7.4.12 |
| Background worker | MX-001 (platform health probe) run queued by the API, handled by the separate worker container through Redis/BullMQ: `succeeded`. To skip the two-person approval, MX-001 was enabled in SQL in this throwaway database only, then disabled again (0 workflows enabled) |
| Outbound | `/readyz`: transport `dry_run`, live mode off; every integration disabled; no message, post or ad call made |

First run (images `cc7c7d971840`):

Production compose file + `deploy/compose.staging.yml`, images `mikxx/app` and `mikxx/edge`
tagged `cc7c7d971840`, `.env.staging` with fresh secrets, the hostnames mapped to the local
machine and Caddy using its local CA in place of Let's Encrypt (the container has no public IP).

- `deploy/deploy.sh preflight staging`: config valid, ports free, DNS warnings (expected).
  This run found and fixed a bug: preflight exited silently when a hostname had no record.
- All services healthy: postgres, redis, api, worker (built-in engine, `dry_run`), mcp, caddy,
  backup (first dump written), monitor (api, mcp, worker, queues, backup ok).
- HTTPS on both hosts, HTTP → HTTPS 308, HSTS; `/readyz`: transport `dry_run`, live mode off.
- `npm run staging:smoke`: **45/45 checks passed**. 44 tools listed. All 21 read-only tools
  called successfully with an OAuth token (IDs that do not exist correctly return `not_found`).
  The 23 write/request tools were listed but not called. Scope enforcement, refresh rotation,
  reuse rejection and revocation all passed. Report: `reports/staging-smoke.json`.
- Workflow catalog registered: 136 entries, all disabled.

Not verified, and cannot be until the server exists: public DNS, Let's Encrypt issuance, a
real claude.ai connection, and Meta, WhatsApp and Anthropic credentials (none provided).
