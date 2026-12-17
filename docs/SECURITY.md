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

Known limits (to review before launch): no MFA yet for dashboard users; JWT revocation is by
expiry or secret rotation; rate limiting is per API instance (move to Redis store when
scaling out); master key rotation needs a re-encryption job.
