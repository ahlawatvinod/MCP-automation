# MIKXX progress reporting

This platform reports its own build progress to mikxx.com (Console → Progress Overview). No automation runs from here, and no brand, contact or message data is read.

## What is sent, and from where

| Reported | Source |
| --- | --- |
| One feature per readiness phase; each scored item is a task. A `launch_ready` phase is sent as completed | `reports/readiness.json` (`npm run readiness`) |
| Test totals | `reports/test-results.json` |
| Build status | `reports/checks.json` (`npm run check`) |
| Branch, commit and whether the tree is clean | git |

Build (unless listed above), deployment and costs go as unknown, because no file records them. Nothing is claimed FINALIZED. A module counts as verified only after mikxx.com has accepted a report from it.

## Commands

- `npm run mikxx:sync -- --dry-run` checks the report with the SDK's own rules, prints the totals and sends nothing. It writes the full report to `.mikxx/progress-input.json`.
- `npm run mikxx:sync` sends it. Without the four values below it prints "MIKXX not configured … Nothing sent." and exits 0. An unchanged report isn't sent twice, one that can't be delivered waits in `.mikxx/` for the next run, and a refused one exits 1.
- `node --test scripts/mikxx/sync.test.mjs` tests the mapping.

## Set-up (owner, item 36 in `docs/DECISIONS-PENDING.md`)

1. mikxx.com → Control Centre → register the MCP Automation Platform. It shows four values once.
2. Set them as environment variables where the sync runs, never in the repository or a client-side variable: `MIKXX_CONNECT_URL`, `MIKXX_PROJECT_ID`, `MIKXX_CONNECT_KEY_ID`, `MIKXX_CONNECT_SECRET`.
3. Run `npm run mikxx:sync` after each batch of work, or from cron.

## Files

| Piece | Where |
| --- | --- |
| MIKXX Connect 2.0.0, a pinned copy. Don't edit it here: change it in `riyanshahlawat/mikxx.com` and reinstall with its `scripts/mikxx-sdk-install.ts` | `integrations/mikxx-connect/` |
| What this project reports | `scripts/mikxx/collect.mjs` |
| Conversion to the SDK's format and sending (the same files in every project) | `scripts/mikxx/sync.mjs`, `scripts/mikxx/send.mjs` |
| Local state and offline queue (git-ignored) | `.mikxx/` |
