# MIKXX Universal MCP Automation Platform

One platform that runs WhatsApp, Facebook, Instagram, lead ads and Meta ads for many brands, with Claude doing support replies and an MCP server so Claude can operate it. Each brand's data, credentials, consent records and permissions are kept apart by the database itself.

**Status: built and tested against a real database. No external integration has been verified live.** Meta, WhatsApp and Anthropic credentials were not available, so every live check is recorded as *skipped*, not passed. See [docs/LAUNCH-READINESS.md](docs/LAUNCH-READINESS.md).

## What is in it

| Part | Where | What it does |
|---|---|---|
| API | `apps/api` | Fastify REST API (81 paths, [docs/openapi.json](docs/openapi.json)), Meta webhooks, policy engine, approval queue |
| Worker | `apps/worker` | Sends messages, processes webhooks, and runs the **built-in workflow engine** |
| MCP server | `apps/mcp` | 44 tools for Claude, stdio and Streamable HTTP, brand-scoped keys ([docs/MCP-TOOLS.md](docs/MCP-TOOLS.md)) |
| Dashboard | `apps/dashboard` | Superadmin overview, approvals, integrations, workflows, audit |
| Workflows | `workflows/` | 120 workflows + reusable sub-workflows, versioned, with dependency graph ([docs/WORKFLOWS.md](docs/WORKFLOWS.md)) |
| Database | `db/migrations` | PostgreSQL 16 with row-level security on every brand table |

n8n is not used. The worker runs the workflow catalog itself: manual runs, cron schedules (in each brand's timezone), and events from the API through a transactional outbox. A workflow that needs a person stops at the approval queue and resumes after the decision. Workflow runs can never approve anything.

## Safety rules the code enforces

- Marketing messages need recorded consent; opt-outs are honoured immediately.
- WhatsApp free-form replies only inside the 24-hour window; outside it, approved templates only.
- Frequency caps, rate limits and per-brand budget caps (all caps start at 0).
- Ad spend, bulk campaigns, publishing, live-mode and admin changes go to the approval queue; critical ones need two different people, and nobody approves their own request.
- Ads are created PAUSED. Live mode is off until two superadmins switch it on.
- Credentials are encrypted (AES-256-GCM); audit and consent logs are append-only.

## Quick start (local)

```bash
cp .env.example .env
```

Fill every empty value (secrets: `openssl rand -base64 32`). Keep `OUTBOUND_TRANSPORT=dry_run` until live verification passes. Then:

```bash
docker compose up -d --build
```

Create the first superadmin with the seed command in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) step 4.

The dashboard and API are served by Caddy on the hosts set in `.env`. Full steps, DNS, backups and the launch checklist are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Connect Claude

Create an MCP key for a brand in the dashboard (Brands → API keys), then use [mcp/claude-desktop.json](mcp/claude-desktop.json) or [mcp/.mcp.json](mcp/.mcp.json). Details in [mcp/README.md](mcp/README.md).

## Tests and checks

```bash
npm test
```

Typecheck, tests, compose config, image build, dashboard against the real API, dependency audit:

```bash
npm run check
```

```bash
npx tsx scripts/test-report.ts
```

```bash
npm run readiness
```

Live checks against Meta and Anthropic, run on a server that has credentials (sending and publishing each need an extra opt-in variable):

```bash
npm run verify:integrations
```

Results: [docs/TEST-REPORT.md](docs/TEST-REPORT.md), `reports/`.

## Documents

[PHASES](docs/PHASES.md) · [API contract](docs/API-CONTRACT.md) · [Security](docs/SECURITY.md) · [Workflows](docs/WORKFLOWS.md) · [MCP tools](docs/MCP-TOOLS.md) · [Deployment](docs/DEPLOYMENT.md) · [Launch readiness](docs/LAUNCH-READINESS.md) · [Owner decisions needed](docs/DECISIONS-PENDING.md) · [Connector inventory](docs/CONNECTOR-INVENTORY.md)
