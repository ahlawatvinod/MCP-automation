# Staging on Coolify (`coolify.mikxx.com`)

Deploys the platform as **one new Coolify application** next to the existing ones. It does
not touch `comms-mcp` (domain `mcp.mikxx.com`), `app.mikxx.com` (Mikxx Forms) or any other
resource. No new server, no Caddy on ports 80/443: Coolify's own proxy terminates HTTPS.

| | |
|---|---|
| Compose file | `docker-compose.coolify.yml` (repository root) |
| Dashboard, REST API, OAuth | `https://automation-staging.mikxx.com` → service `web`, port 80 |
| MCP connector URL for Claude | `https://mcp-staging.mikxx.com/mcp` → service `mcp`, port 8090 |
| Outbound | fixed to `dry_run` in the compose file (not editable in Coolify) |
| Integrations | all off (no Meta or Anthropic values; every brand integration disabled) |

These URLs work only after the steps below, including the DNS records.

## 1. Cloudflare DNS (zone `mikxx.com`)

Find the server's public IPv4 address in Coolify: **Servers → (the server) → General → IP Address**.
Do not take it from DNS: `coolify.mikxx.com` is behind Cloudflare's proxy, so lookups show
Cloudflare's addresses, not the server's.

| Type | Name | Content | Proxy status | TTL |
|---|---|---|---|---|
| A | `automation-staging` | server IPv4 | **DNS only** (grey cloud) | Auto |
| A | `mcp-staging` | server IPv4 | **DNS only** (grey cloud) | Auto |

- DNS only, because Coolify's proxy gets the Let's Encrypt certificates itself, and because
  Cloudflare's proxy ends requests after 100 seconds while MCP tool calls may take up to 250.
- No AAAA records and no change to any existing record (`coolify`, `app`, `mcp` and others).
- Checked 2026-12-17: both names have no record yet. `mcp.mikxx.com` has no record either.

## 2. Server resources (check before deploying)

In Coolify: **Servers → (the server) → Terminal** (or SSH), then:
```bash
nproc; free -h; df -h /; docker compose version
```

| Needed by this stack | Amount |
|---|---|
| Free RAM | about 350 MB in use at idle (measured); memory limits total 3.4 GB; the image build needs about 2 GB briefly. 2 GB free is a safe minimum |
| Free disk | 5 GB (images about 1 GB as they share layers, plus build cache; database and backups grow slowly) |
| CPU | any 2+ vCPU server; limits total 4.3 CPUs (shared, rarely reached) |
| Docker Compose | 2.25+ |

If free RAM is under 2 GB, deploy when nothing else is building.

## 3. Create the application

1. Open project **mikxx** (or a new project **mikxx-automation**), then add an environment
   **staging**. Keep it separate from **production**, where `comms-mcp` is.
2. **+ New → Public Repository** → `https://github.com/ahlawatvinod/mcp-automation` →
   **Check Repository**.
3. Branch `main`. **Build pack: Docker Compose**. **Base Directory** `/`. **Docker Compose
   Location** `/docker-compose.coolify.yml`. Save.
4. Do **not** enable **Connect to predefined network** (Advanced). The stack then stays on its
   own network, separate from other Coolify apps.
5. **Domains**: Coolify lists each service. Set only these two (leave every other service empty):
   - `web`: `https://automation-staging.mikxx.com:80`
   - `mcp`: `https://mcp-staging.mikxx.com:8090`

   The `:80` / `:8090` suffix is the container port; visitors still use normal HTTPS.
6. **Environment Variables**: Coolify creates and stores the secrets on its own:
   `SERVICE_PASSWORD_64_PGSUPER`, `…_PGOWNER`, `…_PGAPP`, `…_REDIS`,
   `SERVICE_REALBASE64_32_MASTERKEY`, `SERVICE_HEX_64_JWT`, `SERVICE_HEX_32_METAVERIFY`.
   Leave them as generated. Copy **SERVICE_REALBASE64_32_MASTERKEY** into your password manager
   (losing it makes stored credentials unreadable). Leave `META_*` and `ANTHROPIC_API_KEY` empty.
   The other variables already have staging defaults (`PUBLIC_BASE_URL`, `MCP_PUBLIC_URL`, …).
7. **Deploy**. The first build takes 5–10 minutes. **Deployment Logs** should end with every
   service running; `migrate` exits 0 (it is excluded from the health status).

## 4. First sign-in

1. **Terminal** → choose the `api` container, then run (replace `<PGOWNER>` with the value of
   **SERVICE_PASSWORD_64_PGOWNER** from **Environment Variables**):
   ```bash
   SEED_ADMIN_EMAIL='you@example.com' SEED_ADMIN_PASSWORD='a long passphrase' SEED_BRAND_SLUG=mikxx SEED_BRAND_NAME=Mikxx SEED_BRAND_URL=https://mikxx.com DATABASE_OWNER_URL='postgres://mikxx_owner:<PGOWNER>@postgres:5432/mikxx' node --import tsx scripts/seed.ts
   ```
   It creates the first superadmin and the Mikxx brand (all integrations off, ad budget 0).
2. Sign in at `https://automation-staging.mikxx.com` → **Workflows → Sync** (136 workflows,
   all disabled).

## 5. Verify (from any computer with Node 22 and this repository)
```bash
AUTOMATION_URL=https://automation-staging.mikxx.com MCP_URL=https://mcp-staging.mikxx.com/mcp SMOKE_EMAIL='you@example.com' SMOKE_PASSWORD='…' SMOKE_BRAND_SLUG=mikxx MIKXX_WRITE_REPORTS=1 npm run staging:smoke
```
Expect **49/49**: Claude's OAuth sequence, 52 tools listed, 25 read-only tools called,
scope refusal, refresh rotation, revocation. Then the two-person approval:
```bash
AUTOMATION_URL=https://automation-staging.mikxx.com SMOKE_EMAIL='you@example.com' SMOKE_PASSWORD='…' SMOKE_BRAND_SLUG=mikxx SMOKE_BOOTSTRAP_REQUESTER=1 npm run staging:approval
```
Expect **18/18**: a brand admin (not a superadmin) requests to enable MX-001, cannot run it or
approve their own request, a different person approves, the worker runs it, and it is
switched off again. The script creates the brand-admin account `staging-requester-…@example.com`.

Finally add the connector in Claude: **Settings → Connectors → Add custom connector** →
`https://mcp-staging.mikxx.com/mcp` → sign in → choose the brand and scopes.

## 6. Redeploy after an update (staging only)

1. Coolify → the staging application (not `comms-mcp`, not any other app) → **Redeploy**.
   It pulls the newest commit of `main`, rebuilds, and the `migrate` service applies new
   database migrations before the API starts (the latest release adds `0014_oauth_payments_sms`).
2. Open `https://automation-staging.mikxx.com` → **Workflows**: 136 catalog workflows;
   **Integrations**: 18 built connectors *Not configured* (WhatsApp, Meta Graph, Marketing API,
   Claude, custom webhook, website API, SMTP, Hostinger Email, Telegram, Gmail, Google Calendar,
   Drive, Sheets, Analytics, LinkedIn, Razorpay, Stripe, SMS), 4 *Pending* (Google Ads, YouTube,
   Maps, CRM). **Setup** lists *Google OAuth app* and *LinkedIn OAuth app*.
   `/docs/openapi.json` lists 150 paths.
3. Re-run §5. Expect **49/49** and **18/18**.

Nothing in a redeploy enables live sending, publishing or ad spend: those stay behind live mode
and the approval queue.

## Internal services and ports

| Service | Image | Port | Networks | Public |
|---|---|---|---|---|
| web | built: `deploy/coolify/web.Dockerfile` (Caddy, HTTP only, dashboard + router) | 80 | app | `automation-staging.mikxx.com` |
| api | built: `deploy/Dockerfile` | 8080 | app, backend | through `web` (`/v1`, `/oauth`, `/.well-known/…`, `/webhooks`, `/healthz`, `/readyz`, `/docs`) |
| mcp | built: `deploy/Dockerfile` | 8090 | app, backend | `mcp-staging.mikxx.com` |
| worker | built: `deploy/Dockerfile` (queues + workflow engine) | none | app, backend | no |
| monitor | built: `deploy/Dockerfile` | none | app, backend | no |
| migrate | built: `deploy/Dockerfile` (one-shot) | none | backend | no |
| postgres | built: `deploy/coolify/postgres.Dockerfile` (16-alpine + role setup) | 5432 | backend | no |
| redis | `redis:7-alpine` (password, AOF) | 6379 | backend | no |
| backup | built: `deploy/coolify/backup.Dockerfile` (daily `pg_dump`, 7 days) | none | backend | no |

- `backend` is `internal: true` (no internet route). Coolify also joins every service to the
  application's own network, which its proxy uses; other Coolify applications are not on it.
- No service publishes a host port. Persistent volumes: `mikxx-pgdata`, `mikxx-redisdata`,
  `mikxx-backups` (listed under **Persistent Storage**; they survive redeploys).
- No repository files are bind-mounted: Coolify resolves bind mounts from its own resource
  directory, so the init, backup and Caddy files are built into the images.

## Public verification (2026-12-17, from outside the server)

| Check | Result |
|---|---|
| DNS | `automation-staging` and `mcp-staging` A → `187.126.127.115`, no AAAA, not proxied |
| HTTPS | Let's Encrypt certificates for both names (issued 2026-12-17, valid to 2027-03-17); HTTP → HTTPS redirect |
| Health | `/healthz` 200 on both hosts; `/readyz`: database up, transport `dry_run`, live mode off |
| Dashboard | 200, CSP, HSTS, `X-Frame-Options: DENY` |
| OAuth discovery | issuer `https://automation-staging.mikxx.com`, S256, registration, revocation; protected-resource document names `https://mcp-staging.mikxx.com/mcp` |
| MCP without credentials | 401 with `WWW-Authenticate` (resource metadata + scopes); invalid token 401; token in query string 400 |
| OAuth without an account | client registration 201; `/oauth/authorize` → `/connect` consent page 200; consent data without sign-in 401; other resource → `invalid_target`; wrong password 401 |
| `staging:smoke`, `staging:approval` | need a superadmin sign-in; run from the `api` container's terminal (below) |

Run the signed-in checks in Coolify → the application → **Terminal** → container `api`
(the image contains the scripts; the password is read without echo and is not saved):
```sh
read -r -p 'Superadmin email: ' SMOKE_EMAIL; read -r -s -p 'Password: ' SMOKE_PASSWORD; echo; export SMOKE_EMAIL SMOKE_PASSWORD
```
```sh
AUTOMATION_URL=https://automation-staging.mikxx.com MCP_URL=https://mcp-staging.mikxx.com/mcp SMOKE_BRAND_SLUG=mikxx npm run -s staging:smoke
```
```sh
AUTOMATION_URL=https://automation-staging.mikxx.com SMOKE_BRAND_SLUG=mikxx SMOKE_BOOTSTRAP_REQUESTER=1 npm run -s staging:approval
```

## Public verification after redeploying 8264c95 (2026-12-17, 13:28 UTC)

From outside the server, without signing in: health 200 on both hosts; `/readyz` database up,
transport `dry_run`, live mode off; HSTS, CSP and `X-Frame-Options` present; 136 API paths
deployed (the release before had 117); every new route (`/v1/mcp/tools`, `/v1/connectors`,
workflow builder, integration center, live stream, custom workflows) answers 401 without a
token and with an invalid one; MCP answers 401 with the `WWW-Authenticate` challenge; OAuth
discovery unchanged; the dashboard serves the new build and all new page routes.
Still to run with a superadmin sign-in (Terminal → `api`, above): `staging:smoke` (expect
49/49) and `staging:approval` (expect 18/18).

Note: the first redeploy kept serving the previous release; a second **Redeploy** built and
started 8264c95. If new routes answer 404 after a redeploy, check the Deployments log.

## Rehearsal (build container, 2026-12-17)

`docker-compose.coolify.yml` run as-is (minus the Coolify-only `exclude_from_hc` key) with the
`SERVICE_*` values generated the way Coolify does, behind a stand-in TLS proxy that forwards
`automation-staging.mikxx.com` → `web:80` and `mcp-staging.mikxx.com` → `mcp:8090`:

- All services healthy; migrate exit 0 (11 migrations); `backend` network internal; no host
  ports except the stand-in proxy's.
- `npm run staging:smoke`: **45/45**; 44 tools; 136 workflows registered (all disabled).
- `npm run staging:approval`: **18/18** (normal two-person flow, no database shortcuts).
- Monitor: api, mcp, worker, queues, backup ok. Backup written. `/readyz`: `dry_run`, live mode off.

Not yet verified: the real Coolify build, Coolify's proxy and certificates, public DNS, and
a real claude.ai connection.
