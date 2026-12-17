# Test report

Generated 2026-12-17T08:35:28.841Z by `tsx scripts/test-report.ts` from files in `reports/`. Re-run `npm run check` and this script to refresh it.

## Automated tests

Run started 2026-12-17T08:25:10.652Z: **503 passed**, 0 failed, 0 skipped, of 503.
Integration tests use a real PostgreSQL 16 database with row-level security. Meta and Claude are replaced by recording fakes; nothing is sent anywhere.

| File | Passed | Failed | Skipped |
|---|---|---|---|
| `tests/integration/ads.test.ts` | 5 | 0 | 0 |
| `tests/integration/ai.test.ts` | 16 | 0 | 0 |
| `tests/integration/analytics.test.ts` | 3 | 0 | 0 |
| `tests/integration/campaigns.test.ts` | 6 | 0 | 0 |
| `tests/integration/contacts.test.ts` | 4 | 0 | 0 |
| `tests/integration/engine.test.ts` | 10 | 0 | 0 |
| `tests/integration/foundation.test.ts` | 7 | 0 | 0 |
| `tests/integration/integrations.test.ts` | 7 | 0 | 0 |
| `tests/integration/kb.test.ts` | 6 | 0 | 0 |
| `tests/integration/leads.test.ts` | 7 | 0 | 0 |
| `tests/integration/mcp-claude-compat.test.ts` | 14 | 0 | 0 |
| `tests/integration/mcp.test.ts` | 9 | 0 | 0 |
| `tests/integration/messaging.test.ts` | 11 | 0 | 0 |
| `tests/integration/meta-sync.test.ts` | 15 | 0 | 0 |
| `tests/integration/oauth.test.ts` | 25 | 0 | 0 |
| `tests/integration/setup.test.ts` | 15 | 0 | 0 |
| `tests/integration/social.test.ts` | 5 | 0 | 0 |
| `tests/integration/support.test.ts` | 11 | 0 | 0 |
| `tests/integration/templates.test.ts` | 3 | 0 | 0 |
| `tests/integration/webhooks.test.ts` | 11 | 0 | 0 |
| `tests/integration/whatsapp-e2e.test.ts` | 17 | 0 | 0 |
| `tests/integration/worker.test.ts` | 2 | 0 | 0 |
| `tests/integration/workflow-coverage.test.ts` | 1 | 0 | 0 |
| `tests/integration/workflows.test.ts` | 5 | 0 | 0 |
| `tests/unit/ai-models.test.ts` | 10 | 0 | 0 |
| `tests/unit/crypto.test.ts` | 6 | 0 | 0 |
| `tests/unit/engine-events.test.ts` | 2 | 0 | 0 |
| `tests/unit/engine.test.ts` | 26 | 0 | 0 |
| `tests/unit/mcp-tools.test.ts` | 13 | 0 | 0 |
| `tests/unit/meta-gateway-sync.test.ts` | 20 | 0 | 0 |
| `tests/unit/meta-gateway.test.ts` | 17 | 0 | 0 |
| `tests/unit/monitor.test.ts` | 4 | 0 | 0 |
| `tests/unit/pilot-check.test.ts` | 4 | 0 | 0 |
| `tests/unit/policy-approvals-budget.test.ts` | 13 | 0 | 0 |
| `tests/unit/policy-messaging.test.ts` | 26 | 0 | 0 |
| `tests/unit/route-contract.test.ts` | 2 | 0 | 0 |
| `tests/unit/setup-helpers.test.ts` | 5 | 0 | 0 |
| `tests/unit/whatsapp-policy.test.ts` | 4 | 0 | 0 |
| `tests/unit/worker-rate-limit.test.ts` | 2 | 0 | 0 |
| `tests/unit/workflow-status.test.ts` | 2 | 0 | 0 |
| `tests/unit/workflows.test.ts` | 132 | 0 | 0 |

## Build and deployment checks

| Check | Result | When | Notes |
|---|---|---|---|
| compose_config | pass | 2026-12-17 08:35 |  |
| compose_smoke | pass | 2026-12-17 08:33 |  |
| dashboard_build | pass | 2026-12-17 08:26 |  |
| dashboard_screens | pass | 2026-12-17 08:26 |  |
| docker_build | pass | 2026-12-17 08:27 |  |
| npm_audit | pass | 2026-12-17 08:26 |  |
| tests_all_green | pass | 2026-12-17 08:26 |  |
| typecheck | pass | 2026-12-17 08:35 |  |

## Live integration verification

Last run: 2026-12-17T08:33:25.675Z. A check counts only when it passed against the real service; *skipped* means it was not run.

| Check | Result | Detail |
|---|---|---|
| meta.whoami | skipped | skipped: VERIFY_META_ACCESS_TOKEN not set |
| whatsapp.templates_list | skipped | skipped: WABA id or token not set |
| whatsapp.marketing_template_approved | skipped | skipped: WABA id or token not set |
| whatsapp.send_test | skipped | skipped: needs phone number id, test recipient and VERIFY_ALLOW_SEND=yes |
| meta.page_read | skipped | skipped: Page id or token not set |
| meta.lead_form_read | skipped | skipped: VERIFY_LEAD_FORM_ID not set |
| meta.ad_account_read | skipped | skipped: ad account id or token not set |
| meta.test_publish | skipped | skipped: needs VERIFY_TEST_PAGE_ID (a test Page) and VERIFY_ALLOW_PUBLISH=yes |
| anthropic.reply | skipped | skipped: ANTHROPIC_API_KEY not set |
| webhook.event_received | skipped | skipped: VERIFY_DATABASE_OWNER_URL (deployed DB, owner role) not set |
| webhook.verified | skipped | derived from webhook.event_received: skipped: VERIFY_DATABASE_OWNER_URL (deployed DB, owner role) not set |
| suite.completed | skipped | 0/0 live checks passed, 11 skipped |

No external integration (WhatsApp Cloud API, Meta Graph, Meta Marketing, Anthropic) has been verified live yet. Run `npm run verify:integrations` on a server with credentials; see `.env.example` for the `VERIFY_*` variables.
