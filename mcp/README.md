# Connecting Claude to Mikxx (MCP)

The Mikxx MCP server (`apps/mcp`) exposes 43 tools (`mikxx_<area>_<verb>`), listed with
their schemas in [docs/MCP-TOOLS.md](../docs/MCP-TOOLS.md). It holds no business logic: every
call goes to the Mikxx API with a **brand-scoped machine key**, so consent, opt-out, the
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
{ "name": "Claude", "client_kind": "mcp", "scopes": ["brand.read", "contacts.read", ...] }
```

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

## 4. claude.ai custom connector (remote, Streamable HTTP)

Run the HTTP server next to the API (`npm run dev:mcp`, or `tsx apps/mcp/src/http.ts` with
`MIKXX_API_URL` and `MCP_PORT`, default 8790) behind HTTPS (the reverse proxy in the deployment
terminates TLS). Endpoints:

- `POST /mcp` — Streamable HTTP, stateless, JSON responses. Requires
  `Authorization: Bearer mkx_mcp_...`; the bearer token **is** the brand key. It is checked
  against `GET /v1/me` (cached 60 s; revocation applies within that time), must belong to a
  brand and have client kind `mcp`, and is forwarded on every API call. `GET`/`DELETE` → 405.
- `GET /healthz` — liveness.

In claude.ai: Settings → Connectors → Add custom connector → URL
`https://mcp.<your-domain>/mcp`. claude.ai custom connectors authenticate with OAuth; this
server currently accepts a bearer key only, so for claude.ai either put an OAuth-capable
gateway in front that injects the brand key, or use Claude Desktop / Claude Code (which can
send the header) until OAuth is added. This is a known gap, not a configured feature.

## Result envelope

Every tool returns `structuredContent` of the form
`{ status: "ok" | "approval_required" | "policy_denied" | "error", data?, approval?, error? }`.
Policy denials (`isError: true`) carry `error.code` (e.g. `outside_service_window`,
`no_marketing_consent`, `opted_out`) and `error.guidance` with the allowed next step.
