# Decisions and inputs only the owner can provide

Work on these items is built and waiting; nothing below was guessed or activated.

| # | Needed | Why it blocks | Unblocks |
|---|---|---|---|
| 1 | Meta Business account with Business Verification, one Meta app (App ID + secret) | Graph, WhatsApp and Marketing API calls need it | Phases 2, 3, 4, 9, 10, 11 live tests |
| 2 | Per brand: WABA ID, phone number ID, system-user token, test phone numbers | Live WhatsApp verification | Phase 3, 7, 8 |
| 3 | Per brand: Facebook Page ID, Instagram business account ID, ad account ID | Publishing and ads verification | Phases 10, 11 |
| 4 | Network access for this build environment to `graph.facebook.com` (currently refused by the session proxy) **or** run `scripts/verify-integrations.ts` on your server | Live tests cannot run from here | All live verification |
| 5 | Anthropic API key (Console account) for the platform | Claude support replies; without it every conversation goes to a person | Phase 7 live test |
| 6 | Ad spend caps per brand (daily, monthly, max % change) | Caps are 0, so no spend is possible | Phase 11 |
| 7 | Consent wording shown on website and lead forms, and which lead-form question records marketing consent | Marketing consent is never assumed | Phases 8, 9 |
| 8 | Which brands/websites to onboard first, their display names and default language | Brand records | Onboarding |
| 9 | Hosting server, domain names and backup location | Production deployment | Phase 17 |
| 10 | Second superadmin person | Live mode and critical approvals need two people | Phase 17 |
| 11 | Whether to add MFA for dashboard sign-in before launch (recommended) | Security hardening | Phase 14 |
| 12 | ~~Whether to ingest daily ad spend~~ **Built (read-only daily sync, 02:30 brand time).** Remaining: confirm the default Page/IG insight metrics after the first real sync | Meta retired several metrics in 2025; defaults are best guesses, overridable per brand | Phase 21 |
| 13 | ~~Comment webhooks~~ **Built.** Remaining: approve each Page subscription (`meta.subscribe_webhooks`) and enable the Instagram `comments` field in the Meta App Dashboard | Comments arrive only after both | Phase 21 |
| 14 | ~~How Claude connects~~ **Built: OAuth (per user) and revocable brand keys.** Remaining: add the connector on claude.ai once DNS/TLS exist and confirm the round trip | Only a real connection proves it | Phase 18 |

## Added in phases 13–20 (continuation)

| # | Needed | Current default (until decided) | Where |
|---|---|---|---|
| 15 | Staging on the existing Coolify server: two A records (`automation-staging`, `mcp-staging` → the Coolify server's IPv4, DNS only) and the Coolify application | checked 2026-12-17: both names have no record; Coolify config ready and rehearsed (45/45, approval 18/18) | docs/COOLIFY.md |
| 16 | Off-site backup location and alert destination (`ALERT_WEBHOOK_URL`, e.g. a Slack incoming webhook) | local `backups/` only; alerts logged only | DEPLOYMENT §11–12 |
| 17 | ~~`POST /v1/admin/users` with `is_superadmin: true` creates a superadmin directly~~ **Closed 2026-12-17:** refused (422 `policy.superadmin_via_setup`); superadmins come only through Setup (bootstrap invite while one exists, otherwise `superadmin.grant` decided by another superadmin). The dashboard's create-user form no longer has the switch | to undo: revert the check in `apps/api/src/routes/brands.ts` | SECURITY known limits |
| 18 | WhatsApp: allow a customer-requested authentication (OTP) template after STOP? Send a confirmation after STOP/START? Accept START as marketing opt-in? | refused / none sent / accepted with the message as evidence | docs/WHATSAPP.md |
| 19 | Enforce double opt-in for marketing | stored in the consent policy, not enforced | docs/SETUP-WIZARD.md |
| 20 | Default monthly AI budget per brand; allow premium Claude Fable 5.2; may the brand `approver` role approve AI spend raises | $25; premium off; yes | docs/ANTHROPIC.md |
| 21 | `/healthz` `ai_available` now means "AI service built", not "key present" (key presence is per brand in `GET /ai`) | as is | docs/ANTHROPIC.md |
| 22 | Required Meta permissions: full list for every brand, or only those for features the brand enables | full list | docs/SETUP-WIZARD.md |
| 23 | A credential pasted with a `channel.connect` request stays stored (encrypted) if the request is rejected | kept; delete in Setup | docs/SETUP-WIZARD.md |
| 24 | Pilot go-live sign-off (`pilot_go_live`) and the cohort plan for other brands | pilot stays dry-run | docs/PILOT-AND-ROLLOUT.md |
| 25 | Should superadmins still apply these directly, without a second person: enable a workflow, set a brand role, issue an API key? Everyone else goes through an approval decided by someone else | kept (audited as `superadmin_enable` etc.); the staging approval check uses a brand admin as requester. Recommendation: require approval for superadmins too once two superadmins exist | `apps/api/src/services/workflows.ts`, `routes/brands.ts` |
| 26 | Production MCP hostname: `mcp.mikxx.com` is already assigned in Coolify to the separate `comms-mcp` app (Hostinger mail/WhatsApp MCP) | not used by this platform; pick another name for production, e.g. `mcp-automation.mikxx.com` | docs/COOLIFY.md |
| 27 | Custom workflows: the superadmin enabling a custom workflow from the dashboard applies directly (same rule as #25); MCP clients and brand admins always need another person | kept consistent with #25 | `apps/api/src/services/custom-workflows.ts` |
| 28 | Which pending connectors to build next (Gmail, Calendar, Drive, Sheets, Google Ads/Analytics, YouTube, LinkedIn, Razorpay, Stripe, SMS, CRM) and test accounts for each. Built since: custom webhooks, website API, SMTP, Hostinger Email, Telegram | the rest shown as Pending; none can be connected | docs/INTEGRATION-SETUP.md |
| 29 | Re-verify Graph API version (`v24.0`) and permission names against current Meta documentation before the first live test (developers.facebook.com is not reachable from the build environment) | sandbox only | docs/INTEGRATION-SETUP.md |
| 30 | Test accounts for the direct connectors: an SMTP or Hostinger mailbox, a Telegram bot token and your own chat id, a webhook receiver URL, a website API key | built and offline-tested; Not configured until credentials are stored | docs/INTEGRATION-SETUP.md |
| 31 | Custom webhook deliveries need no approval (they go to the brand's own system, once the URL passed a real test); email, Telegram and website requests do | kept; daily limit 1,000 per brand | `apps/api/src/services/direct-connectors.ts` |
| 32 | Google Cloud OAuth client and LinkedIn app (owner's accounts), plus test accounts: a Google account with a test sheet and GA4 property, Razorpay and Stripe test keys, a Twilio trial | built and offline-tested; Not configured until set up | docs/INTEGRATION-SETUP.md |
| 33 | Sheet rows and Drive files from workflows need no per-call approval (written to the brand's own Google account after a passed test); email, calendar, SMS, LinkedIn and payment links do | kept; daily limits 1,000 rows / 100 files | `apps/api/src/services/direct-connectors.ts` |
| 34 | LinkedIn API version header and Google/LinkedIn endpoint details: written from the providers' published docs, which this build environment cannot reach; check `LINKEDIN_API_VERSION` (default `202611`) is still supported before the first live post | default kept | `apps/api/src/config.ts` |
| 35 | Payment link limits: Razorpay 10,000 INR, Stripe 1,000 in the account currency per link by default | kept; change in Settings → Max amount | connector settings |
| 36 | Register the MCP Automation Platform in the MIKXX Control Centre and set its four values (`MIKXX_CONNECT_URL`, `MIKXX_PROJECT_ID`, `MIKXX_CONNECT_KEY_ID`, `MIKXX_CONNECT_SECRET`) in the server environment (pending, owner) | `npm run mikxx:sync` collects and sends nothing | docs/MIKXX_SDK.md |

## Credentials needed for live verification (none are available in this build environment)

Enter them in **Setup** on staging (stored encrypted, shown back masked) and as `VERIFY_*` variables for `npm run verify:integrations` on the staging server:

| Credential | For |
|---|---|
| Meta app ID + app secret | app check, `debug_token` permission checks, webhook signatures |
| System-user access token (Mikxx.com business) with the permissions in docs/SETUP-WIZARD.md | Graph, WhatsApp, Marketing reads |
| Webhook verify token (generated in Setup) entered in the Meta app | webhook handshake |
| WABA ID, phone number ID, your own test phone number | template list, approved test send (`VERIFY_ALLOW_SEND=yes`) |
| Facebook Page ID, Instagram professional account ID, test Page | Page/IG reads, test post (`VERIFY_ALLOW_PUBLISH=yes`) |
| Ad account ID, lead form ID | spend sync, lead form read |
| Anthropic API key (staging) | connection test, live structured reply |
| Deployed database owner URL (staging) | proof that a real inbound webhook was processed |
