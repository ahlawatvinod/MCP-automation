# Integration setup (per brand)

Every integration is configured **per brand** in the dashboard: **Integrations** (the
integration center). Keys, numbers, pages and ad accounts of one brand are never visible to
another brand: row-level security in PostgreSQL enforces it, and the integration tests check it.

## What the statuses mean

| Status | Meaning |
|---|---|
| Not configured | No credential stored for this brand |
| Pending | The connector is not built yet, **or** a credential is stored but has never passed a real test |
| Connected | A real test passed in sandbox; not activated for live use |
| Verified | A real test passed and the integration is live-verified |
| Expired | The newest permission check reports an expired token |
| Error | The latest real test failed (the error is shown on the card) |
| Disabled | Credentials exist but the integration is switched off (or was disconnected) |

There is no simulated success. A card turns **Connected** or **Verified** only after a real
call to the provider succeeds from the server (`POST …/integrations/{provider}/test`).
Simulated tests in the repository use offline fakes and never change these statuses.

## Order of work for one brand

1. **Integrations → Credentials → +** store the secret (encrypted with AES-GCM; only a
   fingerprint is ever shown again, never the value).
2. **Integrations → Channels → +** add the asset (WABA, phone number, Page, Instagram account,
   ad account, lead form), with test recipients for WhatsApp sandbox sends.
3. On the connector card press the **flask** (real test). Scopes granted by the token, token
   expiry and asset health are recorded and shown in **Details**.
4. **Webhook self-test** (WhatsApp, Meta): checks the verify-token handshake, a correctly signed
   delivery, and that a forged signature is rejected. It is a local endpoint self-test, not a
   delivery from Meta.
5. **Rocket**: activate sandbox. Live use needs sandbox verification first and then an approval
   by a second person (`integration.go_live`).
6. **Unplug** disconnects: deletes the brand's stored credentials for that provider and switches
   it off; workflows that need it are then blocked (listed under **Dependent workflows**).

## Built connectors

| Connector | Needs (owner provides) | Where it goes | Sandbox behaviour |
|---|---|---|---|
| WhatsApp Cloud API | WABA id, phone number id, system-user token, app secret, webhook verify token, test numbers | Credentials (`whatsapp`), Channels (`waba`, `whatsapp_phone`), Setup → Meta webhooks | Sends only to registered test recipients; platform transport stays `dry_run` until live mode is approved |
| Meta Graph (Pages, Instagram) | Page id(s), Instagram professional account id(s), system-user token with page and Instagram scopes | Credentials (`meta_app`), Channels (`facebook_page`, `instagram_account`, `lead_form`) | Every publish needs an approval; nothing is published during staging |
| Meta Marketing API | Ad account id (`act_…`), system-user token with ads scopes, spend caps | Credentials (`meta_marketing`), Channels (`ad_account`), Ads → Budget | Caps are 0 by default so no spend is possible; campaigns are created paused; activation and budget changes need superadmin approval |
| Claude (Anthropic API) | API key from the Anthropic Console | Credentials (`anthropic`) or the platform `ANTHROPIC_API_KEY` | Drafts replies only; usage and cost are tracked per brand with a monthly budget |

Webhook callback URL (WhatsApp and Meta), shown on the card:
`https://automation-staging.mikxx.com/webhooks/meta` (staging) — set it in the Meta App
Dashboard with the verify token, and subscribe the fields `messages` (WhatsApp) and `feed`,
`leadgen` (Pages) and `comments` (Instagram). Signatures are checked with the app secret
(`X-Hub-Signature-256`); unsigned or forged deliveries are rejected.

Graph API version: `META_GRAPH_VERSION` (default `v24.0`). Check the version and the scope
names against Meta's current documentation before the first live test: the build environment
cannot reach developers.facebook.com, so they were not re-verified in this release.

## Connectors registered but not built (status: Pending)

Gmail, Google Calendar, Google Drive, Google Sheets, Google Ads, Google Analytics, Google Maps,
YouTube, SMTP, Hostinger Email, Telegram, LinkedIn, Razorpay, Stripe, SMS, CRM APIs, website
APIs and custom webhooks. They appear in the integration center as **Pending** with what they
will need, so dependent planning is visible, but nothing can be connected and no workflow can
call them. Each one becomes available only after it is implemented and passes a real test
against a sandbox or test account (`GET /v1/connectors` lists the registry).

## What needs approval

| Action | Approval |
|---|---|
| Go live for an integration | another person (`integration.go_live`) |
| Sending a WhatsApp template campaign, publishing a post, creating or activating ads, changing budgets | approval queue; the requester cannot approve |
| Enabling a custom workflow (MCP, brand admins) | another person (`custom_workflow.enable`) |
| A custom workflow's own approval step | `workflow.step_approval` |
| Changing a member's role | another admin (`brand.member_role`), or the superadmin directly |

## Checks blocked until credentials exist

Real provider tests for WhatsApp, Meta Graph, Marketing API and Claude cannot run until the
owner stores the credentials above for a brand. Until then those cards stay **Not configured**
and the readiness report lists them as blocked, not failed.
