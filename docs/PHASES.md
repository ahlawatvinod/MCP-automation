# Mikxx build plan: 17 phases + continuation

Each phase lists what it delivers, how it is tested, and what must happen before it counts
as launch-ready. Scores are computed by `npm run readiness` from evidence (files, test
results, live verification results, owner sign-offs); see `docs/LAUNCH-READINESS.md`.

Integration rule: an external integration is never "complete" until
`npm run verify:integrations` passes against real sandbox or authorised test assets. Contract
tests against a local mock of the Graph API prove our request/response handling only.

| # | Phase | Delivers | Automated evidence | Needs before launch |
|---|---|---|---|---|
| 1 | Infrastructure | Monorepo, Postgres 16 with RLS, Redis/BullMQ, Docker Compose, Caddy HTTPS, migrations, roles | `foundation.test.ts`, compose config check, image build | Server, DNS, backups, secrets filled |
| 2 | Meta Business integration | Graph API gateway (retry, error mapping, versioned), credential vault, channel accounts | `meta-gateway.test.ts` (contract), `integrations.test.ts` | Meta app, Business verification, system-user token; live `whoAmI` |
| 3 | WhatsApp setup | WABA/phone registration as channels, templates (draft→approval→Meta review→sync), sandbox test recipients | `messaging.test.ts`, template tests | WABA + phone number ID, display name approval, live send to test number |
| 4 | Webhook management | `/webhooks/meta` verify + HMAC signature, idempotent intake, routing to brand, async processing | `webhooks.test.ts` | Webhook subscribed in the Meta app; real event received |
| 5 | Claude MCP connection | MCP server (stdio + Streamable HTTP), brand-scoped keys, 40+ tools with schemas, no approval tools | `mcp.test.ts`, `mcp-tools.test.ts` | Connector added in Claude; remote URL behind HTTPS |
| 6 | AI knowledge base | Documents, chunking, full-text search, versioning, per-brand isolation | `kb.test.ts` | Brand content loaded and reviewed |
| 7 | Customer support automation | Inbound → escalation pre-check → KB → Claude structured reply → confidence check → send or hand off | `support.test.ts` | Anthropic key; live Claude test; staffed escalation queue |
| 8 | Marketing campaigns | Audience with consent/opt-out/frequency filtering, approval-gated launch, batched sends, pause | `campaigns.test.ts` | Approved MARKETING templates; first campaign approved by a person |
| 9 | Lead generation | Meta lead ads intake, website leads, consent only with explicit evidence, scoring | `leads.test.ts` | Lead form subscribed; consent wording reviewed |
| 10 | Social media | FB/IG drafts, approval-gated publish, scheduling | `social.test.ts` | Page + IG business account tokens; live publish test on a test page |
| 11 | Advertising automation | Budget caps, PAUSED creation, 2-person activation, budget guard, immediate pause | `ads.test.ts` | Ad account, spending limits set in Meta, owner budget decision |
| 12 | CRM | Stages, activities, pipeline, lead→contact linkage | `leads.test.ts`, `analytics.test.ts` | — |
| 13 | Superadmin dashboard | Overview, approval queue, integrations matrix, workflows, audit, admin switches | dashboard build + screenshot checks | Admin accounts with strong passwords |
| 14 | Security | RLS, vault, HMAC webhooks, RBAC, append-only audit/consent, rate limits, approval hashing, no secrets in logs | unit + integration tests, `security-review` | Pen test / owner review, key backup |
| 15 | Testing | Unit, integration (real Postgres), contract, MCP, workflow engine, verification harness | `npm test`, `reports/` | Live verification run |
| 16 | Workflows | 120 workflows + reusable sub-workflows on the built-in engine (cron, events, manual, approval resume), versioned config, dependency tracking | `workflows.test.ts`, `engine.test.ts`, `engine` integration test | Per-brand enablement approvals |
| 17 | Production deployment | Runbook, launch checklist, live-mode two-person switch, readiness scoring | compose build, readiness report | Live mode approval by two superadmins |

## Continuation (request phases 13–20, scored as readiness phases 18–24)

| Request phase | Readiness # | Delivers | Automated evidence | Needs before launch |
|---|---|---|---|---|
| 13 Claude Web Connector | 18 | OAuth 2.1 authorization server (DCR, PKCE, rotating refresh, revocation), protected-resource metadata, 401 challenge, per-user brand-scoped grants, expiring and revocable API keys, Connected apps page | `oauth.test.ts`, `mcp-claude-compat.test.ts` | DNS + TLS; connector added on claude.ai and used |
| 14 Integration Setup Wizard | 19 | Superadmin and brand setup items (Meta business/app/system user, WABA, phone, Pages, IG, ad accounts, lead forms, Anthropic, Claude connector, webhooks, domain/server, second superadmin, consent, ad limits) with connect/test/refresh/permissions/disconnect, masked values only | `setup.test.ts`, `setup-helpers.test.ts`, dashboard screens | Owner enters real credentials |
| 15 Deployment | 20 | Two-host Caddy (automation/mcp), staging overlay, deploy/preflight/rollback script, backups + restore, monitor and alerts, health checks, resource limits, log rotation | `monitor.test.ts`, compose config, compose smoke (incl. restore drill) | DNS records, servers, off-site backup location |
| 16 Meta Integration | 21 | Read-only daily ad spend sync, account health, permission checks, Page/IG insights, comment webhooks, approval-gated subscriptions | `meta-gateway-sync.test.ts`, `meta-sync.test.ts` | Live reads with authorised assets |
| 17 WhatsApp Integration | 22 | Inbound end to end, template status webhooks, delivery statuses, consent and opt-outs, escalation, backoff and rate limits, approval-gated test send | `whatsapp-e2e.test.ts`, `whatsapp-policy.test.ts` | WABA, approved test send, real inbound event |
| 18 Anthropic Integration | 23 | Key resolution, model allowlist and prices, usage ledger, per-brand budgets, circuit breaker, failure handling, person-approved KB only | `ai.test.ts`, `ai-models.test.ts` | Staging API key; live reply |
| 19 Full Verification | 15, 16 | Per-workflow coverage with sample data, `docs/WORKFLOW-STATUS.md` (implementation / automated / live per workflow), separate engineering and launch scores | `workflow-coverage.test.ts`, `workflow-status.test.ts` | `verify:integrations` with staging credentials |
| 20 Launch Preparation | 24 | Mikxx.com pilot safety holds and go-live gates (`npm run pilot:check`), workflow waves, rollout cohorts | `pilot-check.test.ts` | Owner sign-offs, brand list |
