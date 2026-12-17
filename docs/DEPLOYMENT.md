# Deployment runbook

Target: one Linux server (4 vCPU / 8 GB RAM / 80 GB SSD is enough to start) with Docker
Engine 24+ and the Compose plugin, a domain you control, and ports 80/443 open.

## 1. DNS
Create A (and AAAA if you have IPv6) records pointing at the server:
`admin.<domain>`, `api.<domain>`, `mcp.<domain>`.

## 2. Configure
```bash
git clone <your repo> mikxx && cd mikxx
```
```bash
cp .env.example .env
```
Fill every empty value. Generate secrets with `openssl rand -base64 32`. Keep
`OUTBOUND_TRANSPORT=dry_run` for now. Store `MIKXX_MASTER_KEY` in your password manager as
well: without it stored credentials cannot be decrypted.

## 3. Start
```bash
docker compose up -d --build
```
The `migrate` job runs first and must exit 0; `api`, `worker` and `mcp` wait for it. Caddy
requests certificates on first start (check `docker compose logs caddy`).

## 4. First superadmin
```bash
docker compose run --rm -e SEED_ADMIN_EMAIL=you@example.com -e SEED_ADMIN_PASSWORD='a long passphrase' -e DATABASE_OWNER_URL="postgres://mikxx_owner:${MIKXX_DB_OWNER_PASSWORD}@postgres:5432/mikxx" migrate node --import tsx scripts/seed.ts
```
Sign in at `https://admin.<domain>`. Create a second superadmin: live mode needs two.

## 5. Workflows (built-in engine)
There is no separate automation server. The `worker` container runs the built-in engine
(`workflows/engine`): it fires cron schedules in each brand's timezone, starts event-driven
workflows, and resumes runs after an approval decision or a timer. Every step calls the API
in-process as a short-lived engine principal, so the same consent, window, template,
budget, isolation and approval rules apply as for any other client.

1. Register the catalog: dashboard → Workflows → Sync (or `POST /v1/admin/workflows/sync`).
2. Every workflow starts disabled for every brand. Enable it per brand through the approval
   queue (dashboard → Workflows → config switch).
3. Run one by hand from the dashboard, or from Claude with the `mikxx_workflows_run` MCP tool.
   Runs appear under Workflows → Runs with status and errors.

To pause all automation, set `ENGINE_ENABLED=false` on the worker and restart it, or use
Admin → pause outbound (sends stop; runs that try to send end `blocked`).

## 5a. Connect Claude (MCP)
Issue a brand key with client kind `mcp` (dashboard → Admin → API keys, approval-gated).
- Claude Code / Desktop (local): see `mcp/` for the stdio config.
- Remote: `https://mcp.<domain>/mcp` with `Authorization: Bearer mkx_mcp_...`.

## 6. Meta setup per brand (sandbox first)
1. In Meta Business Manager create a system user with `whatsapp_business_messaging`,
   `whatsapp_business_management`, `pages_manage_posts`, `pages_read_engagement`,
   `instagram_content_publish`, `leads_retrieval`, `ads_management` as needed.
2. Dashboard → Integrations: store the token (shown back only as a fingerprint), add the
   WABA, phone number ID, page, IG account and ad account as channels, and register your own
   phone numbers as test recipients.
3. In the Meta app, set the webhook URL `https://api.<domain>/webhooks/meta` with the verify
   token from `.env`; subscribe `messages`, `message_template_status_update`, `leadgen`.
4. Press **Test** for each provider. Only a real successful call marks it `sandbox_verified`.
5. Run the live verification suite (sends one message to your own test number only):
   ```bash
   docker compose run --rm --env-file .env migrate node --import tsx scripts/verify-integrations.ts
   ```

## 7. Going live (two-person rule)
1. Activate each brand integration to `sandbox`, run real tests, then request `live`
   (needs `sandbox_verified` + superadmin approvals).
2. Set `OUTBOUND_TRANSPORT=meta`, restart `api` and `worker`.
3. Request platform live mode in the dashboard; a second superadmin approves.
Emergency stop: Admin → pause outbound (immediate, no approval needed).

## 8. Operations
- Backups: `docker compose exec postgres pg_dump -U postgres -Fc mikxx > mikxx-$(date +%F).dump`
  daily; copy off-server; test restores monthly.
- Updates: `git pull && docker compose up -d --build` (migrations are checksummed and
  refuse edited history).
- Logs: `docker compose logs -f api worker`. Tokens and signatures are redacted.
- Rotation: store a new credential with the same label to rotate; rotate `JWT_SECRET` to
  force sign-out.
