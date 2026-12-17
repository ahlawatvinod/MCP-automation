# MIKXX Universal MCP Automation Platform

One platform that runs WhatsApp, Facebook, Instagram, lead ads and Meta ads for many brands, with Claude doing support replies and an MCP server so Claude can operate it. Each brand's data, credentials, consent records and permissions are kept apart by the database itself.

**Status: built and tested against a real database (503 automated tests, 120/120 workflows run with sample data). No external integration has been verified live.** Meta, WhatsApp and Anthropic credentials were not available, so every live check is recorded as *skipped*, not passed. Engineering readiness 100%, launch readiness 59%: see [docs/LAUNCH-READINESS.md](docs/LAUNCH-READINESS.md) and the per-workflow [status](docs/WORKFLOW-STATUS.md).

## What is in it

| Part | Where | What it does |
|---|---|---|
| API | `apps/api` | Fastify REST API (117 paths, [docs/openapi.json](docs/openapi.json)), OAuth 2.1 authorization server for Claude, Meta webhooks and read-only Meta sync, policy engine, approval queue, AI budgets |
| Worker | `apps/worker` | Sends messages, processes webhooks, and runs the **built-in workflow engine** |
| MCP server | `apps/mcp` | 44 tools for Claude, stdio and Streamable HTTP; per-user OAuth or revocable brand keys ([docs/MCP-TOOLS.md](docs/MCP-TOOLS.md), [docs/CLAUDE-CONNECTOR.md](docs/CLAUDE-CONNECTOR.md)) |
| Dashboard | `apps/dashboard` | Overview, approvals, setup wizard, integrations, AI usage and budgets, connected apps, workflows, audit |
| Workflows | `workflows/` | 120 workflows + reusable sub-workflows, versioned, with dependency graph ([docs/WORKFLOWS.md](docs/WORKFLOWS.md)) |
| Database | `db/migrations` | PostgreSQL 16 with row-level security on every brand table (11 migrations) |
| Deployment | `deploy/` | Caddy HTTPS for `automation.` and `mcp.` hosts, staging overlay, deploy/rollback script, backups, monitor ([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)) |

n8n, Make and Zapier are not used. The worker runs the workflow catalog itself: manual runs, cron schedules (in each brand's timezone), and events from the API through a transactional outbox. A workflow that needs a person stops at the approval queue and resumes after the decision. Workflow runs can never approve anything.

## Safety rules the code enforces

- Marketing messages need recorded consent; opt-outs are honoured immediately.
- WhatsApp free-form replies only inside the 24-hour window; outside it, approved templates only.
- Frequency caps, rate limits and per-brand budget caps (all caps start at 0).
- Ad spend, bulk campaigns, publishing, live-mode and admin changes go to the approval queue; critical ones need two different people, and nobody approves their own request.
- Ads are created PAUSED. Live mode is off until two superadmins switch it on.
- Credentials are encrypted (AES-256-GCM); audit, consent and AI usage logs are append-only. Browsers only ever see masked values.
- Every opt-out blocks all business-initiated messages; test messages go only to registered test recipients after approval.
- Claude spend per brand is capped; raising a model, effort or budget needs approval.

## Quick start (local)

```bash
cp .env.example .env
```

Fill every empty value (secrets: `openssl rand -base64 32`). Keep `OUTBOUND_TRANSPORT=dry_run` until live verification passes. Then:

```bash
docker compose up -d --build
```

Create the first superadmin with the seed command in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) §6, then open **Setup** in the dashboard ([docs/SETUP-WIZARD.md](docs/SETUP-WIZARD.md)).

The dashboard and API are served by Caddy on the hosts set in `.env`. Full steps, DNS, backups and the launch checklist are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md); staging status and the DNS records still to create: [docs/STAGING.md](docs/STAGING.md).

## Connect Claude

On claude.ai add a custom connector with the URL `https://mcp.mikxx.com/mcp`; Claude signs each person in with OAuth and they choose the brand and scopes. Claude Code and Desktop can also use a brand MCP key (Connected apps → MCP keys). Steps: [docs/CLAUDE-CONNECTOR.md](docs/CLAUDE-CONNECTOR.md), [mcp/README.md](mcp/README.md).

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

Results: [docs/TEST-REPORT.md](docs/TEST-REPORT.md), [docs/WORKFLOW-STATUS.md](docs/WORKFLOW-STATUS.md) (`npm run workflow:status`), `reports/`. Pilot brand: `npm run pilot:check` ([docs/PILOT-AND-ROLLOUT.md](docs/PILOT-AND-ROLLOUT.md)).

## Documents

[PHASES](docs/PHASES.md) · [API contract](docs/API-CONTRACT.md) · [Security](docs/SECURITY.md) · [Workflows](docs/WORKFLOWS.md) · [MCP tools](docs/MCP-TOOLS.md) · [Deployment](docs/DEPLOYMENT.md) · [Launch readiness](docs/LAUNCH-READINESS.md) · [Owner decisions needed](docs/DECISIONS-PENDING.md) · [Claude connector](docs/CLAUDE-CONNECTOR.md) · [Setup wizard](docs/SETUP-WIZARD.md) · [Meta](docs/META.md) · [WhatsApp](docs/WHATSAPP.md) · [Anthropic](docs/ANTHROPIC.md) · [Workflow status](docs/WORKFLOW-STATUS.md) · [Pilot and rollout](docs/PILOT-AND-ROLLOUT.md) · [Connector inventory](docs/CONNECTOR-INVENTORY.md)
