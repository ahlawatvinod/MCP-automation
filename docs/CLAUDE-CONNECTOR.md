# Claude connector (claude.ai, Claude Desktop, Claude Code)

Mikxx exposes one remote MCP endpoint, `https://mcp.mikxx.com/mcp` (staging:
`https://mcp-staging.mikxx.com/mcp`), Streamable HTTP, stateless, JSON responses, 52 tools (listed live in the dashboard under
**MCP tools**, and in docs/MCP-TOOLS.md).
It accepts two kinds of credentials. Both reach the API with the same brand isolation, scope
checks, policy gates and approval queue as the dashboard; neither can approve anything.

## What Claude requires (checked 2026-12-17)

Sources: claude.com/docs/connectors/building/authentication, claude.com/docs/connectors/building/lazy-authentication,
claude.com/docs/connectors/building/troubleshooting and the support.claude.com article on custom connectors
(the MCP specification site was not reachable from the build sandbox; the Claude docs were).

| Rule | How Mikxx meets it |
|---|---|
| Custom connectors support no auth, a static API key header (`Authorization: Bearer`, never the query string), or OAuth | Static `mkx_mcp_` key in the header, or OAuth. Keys in the query string are refused (400). |
| A static key is shared by everyone in a Team/Enterprise org, so it cannot identify the person | OAuth mode gives every person their own grant on one brand. |
| OAuth = authorization code + PKCE, `code_challenge_method=S256` always; AS metadata lists `code_challenge_methods_supported: ["S256"]` | Authorize refuses missing PKCE or `plain`; metadata lists only S256. |
| Dynamic Client Registration (RFC 7591) when metadata has `registration_endpoint`; "your own OAuth client" also possible | `POST /oauth/register` (public clients `none`, or `client_secret_post`/`basic`); superadmins can pre-register confidential clients. CIMD is not offered. |
| Protected Resource Metadata (RFC 9728): unauthenticated request → **401** (a 200 with an error never triggers sign-in) with `WWW-Authenticate: Bearer resource_metadata="…"`, `scope` recommended; `resource` equals the MCP URL exactly incl. path; only the first `authorization_servers` entry is used; fallback probes `/.well-known/oauth-protected-resource[/mcp]` | MCP server answers 401 with `resource_metadata` + `scope` (+ `error="invalid_token"` when a token was sent) and serves both PRM paths with `resource` = `MCP_PUBLIC_URL`, one authorization server. |
| AS discovery: `/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration` on the issuer | Both served by the API at `https://automation.mikxx.com` (same fields; no ID tokens). |
| RFC 8707: `resource` = canonical MCP URL on authorize and token; tokens audience-bound; MCP server rejects tokens for another resource | Authorize requires `resource` and refuses anything but `MCP_PUBLIC_URL` (`invalid_target`); token endpoint re-checks it; the MCP server compares `/v1/me.resource` with its own URL. |
| Token endpoint accepts `application/x-www-form-urlencoded`, RFC 6749 errors | Form and JSON bodies; `invalid_grant`, `invalid_client`, `invalid_target`, `invalid_scope`, `unsupported_grant_type`; `Cache-Control: no-store`. |
| Claude refreshes on 401 and up to 5 min before expiry; rotate refresh tokens for public clients; requests `offline_access` if listed | Access 1 h, refresh 30 d, rotated on every use; replaying an old refresh token revokes the whole grant. `offline_access` is listed. A refresh token is always issued (see below). |
| No `scope` in the 401 → Claude requests every PRM `scopes_supported` | The 401 carries `scope` (all grantable scopes); the person narrows them on the consent screen. |
| Callbacks: `https://claude.ai/api/mcp/auth_callback` (web, Desktop, mobile); Claude Code `http://localhost:<port>/callback` / `127.0.0.1` | DCR accepts exactly these (loopback port ignored at authorize), plus `OAUTH_EXTRA_REDIRECT_URIS`. |
| 403 with `error="insufficient_scope"` triggers step-up; other 403s are terminal | Not used at HTTP level: a missing scope comes back as a tool error, so the connection stays up. |
| 10 s timeouts on discovery/registration/token; public HTTPS on 443 with an IPv4 A record; a redirect to another host drops the Authorization header | All endpoints answer from the database without external calls. No redirects on `/mcp`. DNS/TLS is a deployment step (deploy/). |

## Two modes: which to use

| | Static API key (`mkx_mcp_…`) | OAuth (per person) |
|---|---|---|
| Who it identifies | The brand key (shared by whoever holds it) | One person, one brand |
| Use for | One operator; Claude Code / Claude Desktop with a header; automation | claude.ai, and any time more than one person connects; required for Team/Enterprise orgs |
| Scopes | Chosen when the key is issued | The person picks; never more than their current role allows; re-checked on every request |
| Audit | `actor_kind=mcp`, `actor_id` = key id | `actor_kind=mcp`, `actor_id` = the person's user id |
| Revocation | Dashboard → Connected apps → MCP keys (or `DELETE /v1/brands/{id}/api-keys/{keyId}`); optional expiry | The person (Connected apps → Mine), a brand admin (→ Brand), a superadmin (disable the client), or the client (RFC 7009) |
| Issued by | Superadmin directly; brand admin through an approval | The person, on the consent screen |

## Setup

Prerequisites (owner): DNS A records for `automation.mikxx.com` and `mcp.mikxx.com`, the
deployment in `deploy/` running with valid certificates, and in the environment
`PUBLIC_BASE_URL=https://automation.mikxx.com`, `MCP_PUBLIC_URL=https://mcp.mikxx.com/mcp`.
Check from outside: `curl -i -X POST https://mcp.mikxx.com/mcp` must answer 401 with a
`WWW-Authenticate` header, and `curl https://mcp.mikxx.com/.well-known/oauth-protected-resource`
must name `https://automation.mikxx.com`. The setup wizard's "Claude connector" item runs the
same discovery check.

### claude.ai (OAuth, recommended)

1. Settings → Connectors → **Add custom connector**.
2. Name `Mikxx`, URL `https://mcp.mikxx.com/mcp`. Leave the OAuth client fields empty
   (Claude registers itself), or paste a client id/secret a superadmin created under
   Connected apps → OAuth clients (redirect URI `https://claude.ai/api/mcp/auth_callback`).
3. **Connect** → the Mikxx sign-in opens → sign in → choose the brand and the scopes → **Allow**.
4. In a chat, enable the Mikxx connector. On Team/Enterprise plans an owner adds the connector
   once for the org; each member then connects with their own Mikxx account.

To connect a second brand, add the connector again (one connection = one brand).

Staging: dashboard `https://automation-staging.mikxx.com`, connector URL
`https://mcp-staging.mikxx.com/mcp`. The **MCP tools** page shows the URL with a copy button.

### What Claude can do once connected

- Discover tools (`tools/list`); each tool states the scope it needs and the approvals it can create.
- Read and manage workflows: list the workflow dashboard, create and edit custom workflows,
  request enabling (approval by another person), run enabled workflows, read runs. Workflows
  created this way show up in the dashboard immediately with creator, time, version and audit
  history (docs/CUSTOM-WORKFLOWS.md).
- CRM (contacts, leads, pipeline), conversations and escalations, integration status, reports.
- Anything sensitive (sending, campaigns, publishing, ads, budget, enabling) becomes a request in
  **Approvals**; no tool can approve, store credentials, toggle live mode or issue keys.

### claude.ai with a static key

Add custom connector → URL `https://mcp.mikxx.com/mcp` → API key / header authentication →
header `Authorization`, value `Bearer mkx_mcp_…`. Every org member using it acts as that key.

### Claude Code

```
# OAuth (browser sign-in, loopback callback)
claude mcp add --transport http mikxx https://mcp.mikxx.com/mcp
# or a static brand key
claude mcp add --transport http mikxx https://mcp.mikxx.com/mcp --header "Authorization: Bearer $MIKXX_MCP_KEY"
```

`mcp/.mcp.json` has both variants (`mikxx-oauth`, `mikxx-remote`) and the local stdio server.

### Claude Desktop

Add the same URL as a custom connector (OAuth), or run the stdio server with a key
(`mcp/claude-desktop.json`).

## Security properties

- Codes, access tokens, refresh tokens and client secrets are random (256-bit) and stored only
  as SHA-256 hashes. Client secrets and API keys are shown once.
- Codes are single use and live 60 s; a replayed code revokes the grant it produced.
  Authorization requests expire after 10 minutes.
- PKCE S256 is mandatory; `redirect_uri` must match exactly (loopback: any port).
- Tokens are bound to `MCP_PUBLIC_URL`; the MCP server refuses tokens issued for another resource.
- Effective scopes = grant scopes ∩ the person's **current** role on the brand ∩ machine-grantable
  scopes, re-read on every request. Removed membership, disabled user, suspended brand, revoked
  grant, disabled client or expired token → 401. `approvals.decide`, `credentials.manage`,
  `brand.manage` and `integrations.manage` can never be granted; OAuth principals are refused by
  every human-only route (approval decisions, consent, connection management).
- Revocation is immediate at the API and takes effect at the MCP server within 30 s (bearer cache).
- `/oauth/register` (100 per 10 min per IP; 8 KB bodies) and `/oauth/token` (60 per min per IP
  and client) are rate-limited more strictly than the API default.
- Every consent, denial, grant, refresh, revocation, client registration and client change is in
  the audit log. Calls made through Claude are audited as `actor_kind=mcp` with the person's id.
- Refresh tokens are always issued (Claude refreshes silently); the connection ends when someone
  revokes it, the refresh token is unused for 30 days, or the person loses access.

## Verified here vs. needs the live test

Tested in this repository (`tests/integration/oauth.test.ts`, `tests/integration/mcp-claude-compat.test.ts`),
with the API and MCP server on real local ports: static-key initialize/tools/list; 401 challenge
format; query-string refusal; GET 405; PRM → AS metadata → DCR with claude.ai's callback →
authorize with PKCE + resource → consent → code → form-encoded token exchange → initialize,
tools/list, a read-only tool call → refresh rotation → wrong-audience token refused → revocation
reaching the MCP server within the cache window; plus code reuse, refresh reuse, role changes,
expired keys and tokens, brand isolation and management routes.

Only a real claude.ai connection can confirm (owner step, after DNS and TLS are live):
reachability from Anthropic's egress (public IPv4, port 443, certificate chain); that claude.ai
accepts the DCR response and the consent redirect round trip in a real browser; Claude's exact
`scope` and `resource` values; refresh behaviour over hours (including whether claude.ai ever
replays a rotated refresh token, which would revoke the connection); and the org-level connector
flow on Team/Enterprise plans. Record the result in docs/LAUNCH-READINESS.md; until then the
Claude connector is "implemented, locally tested", not verified.
