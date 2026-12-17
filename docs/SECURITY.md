# Security model

| Concern | Control | Where |
|---|---|---|
| Brand data isolation | Postgres row-level security on every brand table, `FORCE`d; app role is not owner and has `NOBYPASSRLS`; every request runs in a transaction with `SET LOCAL app.brand_id` | `db/migrations`, `apps/api/src/db.ts`, `tests/integration/foundation.test.ts` |
| Credential isolation | AES-256-GCM, per-brand key derived by HKDF from the master key, brand id as AAD; API returns fingerprints only | `packages/core/src/crypto.ts`, `services/credentials.ts` |
| Machine access | Brand-scoped API keys (hash only stored), explicit scopes; machine keys can never decide approvals, manage credentials or toggle live mode, even with `*` | `packages/core/src/rbac.ts`, `auth.ts` |
| Human approvals | Spend, bulk sends, publishing, sensitive and admin actions create approval requests; no self-approval; two-person rule and superadmin requirement where configured; payload SHA-256 re-checked before execution; executes once | `policy/approvals.ts`, `services/approvals.ts` |
| Messaging compliance | Consent log (append-only), opt-out keywords (EN/HI), 24-hour window, approved templates only outside it, marketing frequency cap, sandbox recipient allowlist, platform pause | `policy/messaging.ts`, `services/messaging.ts` |
| Ad spend | Zero caps by default, budget guard (daily, monthly, step size), campaigns created PAUSED, activation needs two approvers, pause always allowed | `policy/budget.ts`, `services/ads.ts` |
| Webhooks | HMAC-SHA256 over the raw body with timing-safe compare, idempotency keys, unknown assets stored not processed | `routes/webhooks.ts` |
| Auth | scrypt passwords (min 12 chars), short-lived JWT, memberships re-read per request, login rate limit | `routes/auth.ts` |
| Audit | Append-only `audit_log` (trigger + revoked UPDATE/DELETE for the app role) | migration 0001/0003 |
| Transport | Caddy HTTPS with HSTS; only Caddy is exposed | `deploy/Caddyfile`, `docker-compose.yml` |
| Secrets in logs | Fastify logger redacts authorization and signature headers; gateway never logs tokens | `app.ts`, `integrations/meta` |
| AI safety | No reply invented without Claude; hard escalation triggers; confidence threshold; refusals and failures hand off to people | `policy/escalation.ts`, `services/inbound.ts` |
| Live traffic | `OUTBOUND_TRANSPORT=dry_run` default, platform `live_mode` false by default and needs two superadmins | `.env.example`, `routes/brands.ts` |
| Claude connector (OAuth) | Authorization code + PKCE S256 only; opaque tokens stored as SHA-256; access tokens 1 h bound to the MCP URL (audience); refresh tokens rotate and a replayed refresh token or code revokes the grant; effective scopes = grant ∩ the person's current role ∩ machine-grantable, re-read per request; OAuth principals refused by human-only routes; revocation reaches the MCP server within 30 s; credentials in query strings refused | `services/oauth.ts`, `routes/oauth.ts`, `apps/mcp/src/http.ts` |
| API keys | Hash only, explicit scopes, optional expiry, revocable, `last_used_at` | migration 0007, `routes/brands.ts` |
| Setup wizard secrets | Write-only; shown back as fingerprints; two one-time reveals (webhook verify token, invite link); invite token stored hashed; platform secrets in a platform-only vault table (HKDF context "platform"); wizard state holds nothing secret | `routes/setup.ts`, `services/setup-items`, `services/platform-secrets.ts` |
| Approvals via Claude | A person acting through Claude (OAuth, recorded as kind `mcp` with their user id) cannot approve their own request; machines never decide | `policy/approvals.ts` |
| Meta writes | Read-only sync; the only write (`subscribed_apps`) runs from an approved executor; additional accounts of a kind need `channel.connect` approval; comment data minimised (2000 chars, cleared on removal) | `services/meta-sync.ts`, `routes/meta.ts` |
| WhatsApp | Opt-out blocks every business-initiated message; 131050 revokes marketing consent; throughput errors back off per brand; test send approval-gated to registered recipients; status route masks numbers | `services/whatsapp.ts`, `services/messaging.ts` |
| Anthropic | Key order brand vault → platform vault → env; only source and fingerprint returned; errors redacted (incl. `sk-ant-`); append-only usage ledger; per-brand budgets and circuit breaker; spend raises need approval; only person-approved KB documents reach Claude | `services/ai-*.ts`, `ai/` |
| Logs | Caddy access log drops Authorization, Cookie, signature headers and redacts `code`, `access_token`, `hub.verify_token`; API redacts OAuth and setup-wizard body fields | `deploy/Caddyfile`, `app.ts` |

Known limits (to review before launch): no MFA yet for dashboard users; JWT revocation is by
expiry or secret rotation; rate limiting is per API instance (move to Redis store when
scaling out); master key rotation needs a re-encryption job; no OAuth step-up (403 insufficient_scope) — a missing scope returns a tool error; superadmins apply some admin changes directly (enable a workflow, set a brand role, issue an API key) without a second person (DECISIONS-PENDING #25). New superadmins come only through Setup (`POST /v1/admin/users` refuses `is_superadmin`).
