# Connecting Claude to Mikxx (MCP)

The Mikxx MCP server (`apps/mcp`) exposes 44 tools (`mikxx_<area>_<verb>`), listed with
their schemas in [docs/MCP-TOOLS.md](../docs/MCP-TOOLS.md). It holds no business logic: every
call goes to the Mikxx API with a **brand-scoped machine key** or a person's **OAuth access
token** (one brand, that person's role), so consent, opt-out, the
24-hour window, templates, frequency caps, ad budgets, sandbox/live mode, brand isolation
and approvals are enforced by the API exactly as for the dashboard and the built-in workflow engine.

There is deliberately **no tool to approve or reject requests, change credentials, toggle
live mode or issue keys**. Actions that spend money, reach many people or publish return
`status: "approval_required"` with an `approval_id`; a person approves in the dashboard and
Claude follows up with `mikxx_approvals_get`.

## 1. Get a key

A superadmin issues an MCP key per brand (a brand admin's request becomes an approval):

```
POST /v1/brands/{brandId}/api-keys
{ "name": "Claude", "client_kind": "mcp", "scopes": ["brand.read", "contacts.read", ...], "expires_in_days": 90 }
```

`expires_in_days` is optional (no expiry when omitted); expired and revoked keys stop working
at once. Keys are listed (prefix, last use, expiry) and revoked under Connected apps in the dashboard.

The key (`mkx_mcp_...`) is shown once. Grant only the scopes the brand needs; each tool's
required scope is in docs/MCP-TOOLS.md. `approvals.decide`, `credentials.manage`,
`brand.manage` and `integrations.manage` can never be granted to a machine key.

## 2. Claude Desktop (stdio)

Copy `claude-desktop.json` into Claude Desktop's config (`claude_desktop_config.json`), set the
absolute path to this repository, `MIKXX_API_URL` and the key. Requires Node 22+ and
`npm install` in the repository.

## 3. Claude Code

Copy `.mcp.json` to the project root (or run
`claude mcp add mikxx -e MIKXX_API_URL=... -e MIKXX_API_KEY=... -- npx tsx apps/mcp/src/stdio.ts`).
Export `MIKXX_MCP_KEY` in your shell; never commit a key. The `mikxx-remote` entry uses the
HTTP endpoint below instead of a local process.

## 4. Remote endpoint (claude.ai, Claude Desktop, Claude Code over HTTP)

Run the HTTP server next to the API (`npm run dev:mcp`, or `tsx apps/mcp/src/http.ts`) behind
HTTPS. Environment: `MIKXX_API_URL` (internal API address), `MCP_PUBLIC_URL` (the exact public
URL, e.g. `https://mcp.mikxx.com/mcp`), `MCP_PORT` (default 8790), optional
`MIKXX_OAUTH_ISSUER` (default: asked from the API's metadata) and `MCP_KEY_CACHE_MS` (≤ 30000).

- `POST /mcp` — Streamable HTTP, stateless, JSON responses. Accepts
  `Authorization: Bearer mkx_mcp_...` (static brand key, client kind `mcp`) or
  `Authorization: Bearer mko_at_...` (OAuth access token, which must have been issued for
  `MCP_PUBLIC_URL`). Credentials in the query string are refused (400). A validated bearer is
  cached for at most 30 s, so revocation takes effect here within 30 s (at the API immediately).
  `GET`/`DELETE` → 405.
- Without a valid bearer: HTTP 401 with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource", scope="..."`
  (plus `error="invalid_token"` when a token was sent). This starts Claude's OAuth sign-in.
- `GET /.well-known/oauth-protected-resource` (also `/.well-known/oauth-protected-resource/mcp`)
  — RFC 9728 metadata: `resource` = `MCP_PUBLIC_URL`, `authorization_servers` = the API's issuer.
- `GET /healthz` — liveness.

**claude.ai** (Settings → Connectors → Add custom connector → `https://mcp.mikxx.com/mcp`):
each person signs in to Mikxx, picks one brand and the scopes to allow (never more than their
role). **Claude Code**: `claude mcp add --transport http mikxx https://mcp.mikxx.com/mcp`
(OAuth in the browser), or with a static key:
`claude mcp add --transport http mikxx https://mcp.mikxx.com/mcp --header "Authorization: Bearer $MIKXX_MCP_KEY"`.
Full setup, security properties and what still needs a live test: [docs/CLAUDE-CONNECTOR.md](../docs/CLAUDE-CONNECTOR.md).

## Result envelope

Every tool returns `structuredContent` of the form
`{ status: "ok" | "approval_required" | "policy_denied" | "error", data?, approval?, error? }`.
Policy denials (`isError: true`) carry `error.code` (e.g. `outside_service_window`,
`no_marketing_consent`, `opted_out`) and `error.guidance` with the allowed next step.
