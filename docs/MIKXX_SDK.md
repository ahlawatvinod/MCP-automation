# MIKXX Universal SDK 2.0

This platform reports its **own build progress** to the MIKXX Control Centre (mikxx.com, Projects → Progress Overview) with the vendored SDK in `mikxx/sdk` (version in `mikxx/sdk/VERSION`; replace the folder from mikxx.com to upgrade, never edit it here). The SDK adds no automation: social, WhatsApp and ads automation stay in this platform's own engine, and the report holds aggregates only (no brands' contacts, messages, consent records or credentials).

## What is reported

`mikxx/collect.mjs` reads these files on every run; no number is copied into code:

| Report part | Source |
| --- | --- |
| Modules and features | `reports/readiness.json` (`npm run readiness`). One feature per readiness phase; each scored item (build, tests, check, live verification, owner sign-off) is one task, done when `ok`. Per-phase test counts come from the phase's test items. A phase is sent as finalized only when readiness marks it `launch_ready` (today: phase 12, CRM) and it has passing tests; the SDK downgrades anything less. |
| Module mapping | `ai-automation`: phases 5, 6, 7, 16, 18, 23 · `social`: 2, 3, 4, 10, 21, 22 · `ad-creatives`: 11 · `sales-marketing`: 8, 9 · `crm`: 12 · `security-performance`: 14 · `qa`: 15 · `tooling`: 1, 13, 17, 19, 20, 24 (and any new phase) |
| Tests | `reports/test-results.json` (Vitest JSON) |
| Build | `reports/checks.json` (typecheck, image build, dashboard build) |
| Repository | git branch, commit and whether the tree is dirty |

Not reported: deployment (staging DNS does not exist yet, see `docs/DECISIONS-PENDING.md` #15), errors, costs, usage and KPIs. Refresh the source files with `npm run check` and `npm run readiness` before syncing.

## Commands

- `npm run mikxx:check`: builds the report and validates it (run in CI).
- `node mikxx/sdk/mikxx-sdk/cli.js --dry-run`: prints the report JSON.
- `npm run mikxx:sync`: sends it (only changes since the last send; a full report once a day). State and the offline queue are in `.mikxx/` (git-ignored).

## Configure

Register the platform in the MIKXX Control Centre, then set four values in the **server** environment only (never in the repository, `.env.example` or the dashboard):

`MIKXX_CONNECT_URL`, `MIKXX_PROJECT_ID`, `MIKXX_CONNECT_KEY_ID`, `MIKXX_CONNECT_SECRET`

Until they are set, `mikxx:sync` collects, prints "MIKXX not configured ... nothing sent" and exits 0. Then run it from cron on the server, for example every 6 hours: `cd /path/to/mcp-automation && npm run mikxx:sync`.
