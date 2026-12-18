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
| Custom webhook | HTTPS endpoint URL; a signing secret (16+ characters); optionally a second secret for inbound deliveries | Credentials (`custom_webhook`, label `default`; label `inbound` for inbound), card → Settings | Test = one signed `mikxx.ping` to your URL. Deliveries are `dry_run` while transport is `dry_run`; daily limit (default 1,000) |
| Website API | Site base URL (https), API key, health path, allowed paths | Credentials (`website_api`), card → Settings | Test = `GET` on the health path. Every changing request needs approval and must match an allowed path |
| SMTP email | Host, port (465 TLS or 587 STARTTLS), username, password, sender address, test recipients | Credentials (`smtp`, the password), card → Settings | Test = connect, TLS and login; **sends nothing**. Each email needs approval; sandbox sends only to test recipients |
| Hostinger Email | Mailbox address and password, sender address, test recipients | Credentials (`hostinger_email`), card → Settings | Preset `smtp.hostinger.com:465` (TLS), as Hostinger publishes it; otherwise as SMTP |
| Telegram Bot API | Bot token from @BotFather; test chat ids (send `/start` to the bot, then read the id) | Credentials (`telegram`), card → Settings | Test = `getMe`. Each message needs approval; sandbox sends only to test chats. Webhook registration (`setWebhook`) needs approval |
| Gmail | Platform Google OAuth app (once); the brand's Google account; test recipients | Card → Settings → **Connect account** | Scope `gmail.send` only (cannot read mail). Test = token refresh with that scope granted; **sends nothing**. Each email needs approval; sandbox: test recipients only |
| Google Calendar | As Gmail; calendar ID (default `primary`); test attendees | Card → Settings → Connect account | Scope `calendar.events`. Test = `events.list`. Events are created with `sendUpdates=none` (no invitation emails), one approval each; sandbox: test attendees only |
| Google Drive | As Gmail | Card → Settings → Connect account | Scope `drive.file`: Mikxx sees only files it created. Test = `files.list`. Text/CSV/JSON files from workflows, daily limit |
| Google Sheets | As Gmail; spreadsheet ID and tab name | Card → Settings → Connect account | Scope `spreadsheets`. Test = read the sheet and check the tab exists. Rows appended from workflows (`RAW`, insert rows), daily limit |
| Google Analytics 4 | As Gmail; GA4 property ID (numbers) | Card → Settings → Connect account | Scope `analytics.readonly`. Test = property metadata. Reports are read-only |
| LinkedIn (member posts) | Platform LinkedIn app with *Sign In with LinkedIn using OpenID Connect* and *Share on LinkedIn* (once); the member signs in | Card → Settings → Connect account | Test = `userinfo`. No sandbox for posts: they need live activation (two-person) and one approval each. Tokens last 60 days, then reconnect (card shows *Expired*) |
| Razorpay | Key ID (`rzp_test_…` first) in Settings, key secret as credential; webhook secret as credential label `webhook` | Credentials (`razorpay`), card → Settings | Test = list payments. Payment links need approval and stay under *Max amount*; Razorpay is told not to SMS/email anyone. Sandbox: test keys only |
| Stripe | Secret key `sk_test_…` (or a restricted key with Prices and Payment Links write); webhook signing secret as label `webhook` | Credentials (`stripe`), card → Settings | Test = list payment links. Each link = one price + one payment link, idempotent, approval and *Max amount*. Sandbox: test keys only |
| SMS (Twilio) | Account SID, sender number or Messaging Service SID, auth token, test numbers (E.164) | Credentials (`sms`, the auth token), card → Settings | Test = fetch the account (must be active); **sends nothing**. Each SMS needs approval; sandbox: test numbers only. Trial accounts can only text verified numbers |

Webhook callback URL (WhatsApp and Meta), shown on the card:
`https://automation-staging.mikxx.com/webhooks/meta` (staging) — set it in the Meta App
Dashboard with the verify token, and subscribe the fields `messages` (WhatsApp) and `feed`,
`leadgen` (Pages) and `comments` (Instagram). Signatures are checked with the app secret
(`X-Hub-Signature-256`); unsigned or forged deliveries are rejected.

Graph API version: `META_GRAPH_VERSION` (default `v24.0`). Check the version and the scope
names against Meta's current documentation before the first live test: the build environment
cannot reach developers.facebook.com, so they were not re-verified in this release.

### Direct connectors (custom webhook, website API, SMTP, Hostinger Email, Telegram)

These need no Meta or Google app review. Steps for each, in the dashboard (**Integrations**):

1. **Credentials → +**: store the secret (password, token, API key or signing secret) under the
   connector's provider name. Only a fingerprint is shown afterwards.
2. Card → **Settings** (sliders icon): enter the non-secret settings and **Save**. Changing the
   destination (host, URL, username) after a passed test resets the card to *Pending* until it
   is tested again.
3. Card → **Run real test** (flask): one real call, recorded as it happened. Only a passed test
   makes the card *Connected*.
4. Card → **Activate sandbox** (rocket), then Settings → **Request a send** (paper plane) to a
   test recipient. Someone other than the requester approves it in **Approvals**; the worker
   sends it, or records `dry_run` while the platform transport is `dry_run`.
5. Going live is the usual two-person `integration.activate_live` approval.

Every outbound action and every inbound delivery is one row in the delivery log (Settings →
Deliveries; `GET /v1/brands/{id}/connectors/deliveries`), with a masked recipient and no body
or secret. Destinations must be `https://` and resolve to public addresses: loopback, private,
link-local (cloud metadata) and other reserved ranges are refused, and redirects are not
followed.

#### Custom webhooks

Outbound deliveries (from a workflow step `webhookDeliver`, or `POST …/connectors/custom_webhook/deliver`
with `{event, data}`) are `POST` requests with a JSON body `{id, type, brand_id, created_at, data}` and:

| Header | Value |
|---|---|
| `X-Mikxx-Event` | the event name |
| `X-Mikxx-Delivery` | the delivery id (use it to ignore repeats) |
| `X-Mikxx-Timestamp` | Unix seconds |
| `X-Mikxx-Signature` | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` with the signing secret |

To verify on your side: recompute the HMAC over the exact bytes received, compare in constant
time, and refuse timestamps more than 5 minutes old.

Inbound: switch on *Accept signed inbound deliveries*, store a second credential with label
`inbound`, and send `POST /hooks/custom/{brandId}` with the same three headers (signed with the
inbound secret) and a JSON object body (`{"event": "order.paid", "data": {…}}`, at most 16 KB of
data). Each delivery id is accepted once (repeats answer `duplicate`) and starts custom workflows
triggered by `webhook.received` with `{delivery_id, event, data}`.

#### Telegram

Settings → *Accept updates*, then **Request webhook registration**. Once someone approves it, the
worker calls `setWebhook` with `https://<api host>/hooks/telegram/{brandId}` and a per-brand
secret token; updates without that token are refused. Each update id is accepted once and
starts workflows triggered by `telegram.received` with `{delivery_id, update_id, chat_id,
from_username, text}`.

### Google and LinkedIn (OAuth)

One OAuth app per provider serves every brand. A superadmin sets it up once:

1. **Google**: Google Cloud Console → APIs & Services → enable Gmail API, Google Calendar API,
   Google Drive API, Google Sheets API and Google Analytics Data API → OAuth consent screen
   (External; add the scopes above) → Credentials → *OAuth client ID* → Web application →
   Authorized redirect URI `https://automation-staging.mikxx.com/oauth/connectors/callback`.
   While the consent screen is in *Testing*, only listed test users can connect and refresh
   tokens expire after 7 days; publishing it with `gmail.send` and `spreadsheets` requires
   Google's verification.
2. **LinkedIn**: LinkedIn Developer Portal → create an app → Products: *Sign In with LinkedIn
   using OpenID Connect* and *Share on LinkedIn* → Auth → redirect URL as above.
3. Dashboard → **Setup** → *Google OAuth app* / *LinkedIn OAuth app* → Configure (client ID and
   secret; the secret goes to the platform vault) → **Test connection**. The test sends an
   invalid code to the token endpoint: a right client is told the code is bad, a wrong one
   `invalid_client`. Nothing is authorised. (`GOOGLE_OAUTH_CLIENT_ID/SECRET` and
   `LINKEDIN_CLIENT_ID/SECRET` env vars are a fallback.)

Then, per brand, card → Settings → **Connect account** (sign-in icon) opens Google or LinkedIn.
Each connector asks only for its own scope (Gmail never gets Drive access) plus `openid email`.
The browser carries only a one-time `state` (10 minutes); Google sign-ins also use PKCE. The
refresh token (Google) or access token (LinkedIn) is stored encrypted as the connector's
credential and is never shown; the card shows the account's email and the granted scopes.
Connecting makes the card *Pending*: run the test to make it *Connected*. If the person
unticks a permission on the consent screen, the test fails with `missing_scopes`.

LinkedIn posts use `POST https://api.linkedin.com/rest/posts` with `LinkedIn-Version`
(`LINKEDIN_API_VERSION`, default `202611`) and `X-Restli-Protocol-Version: 2.0.0`; text is
escaped for LinkedIn's "little text" format.

### Payment links and payment webhooks (Razorpay, Stripe)

A payment link is created only after an approval, under the connector's *Max amount* (smallest
currency unit: paise, cents), and in sandbox only with test keys. The link URL appears in the
delivery log; Mikxx does not send it to anyone (Razorpay's own SMS/email notifications are
switched off). Payment webhooks: switch on *Accept payment webhooks*, store the provider's
webhook secret as credential label `webhook`, and register

- Razorpay: `https://<api host>/hooks/razorpay/{brandId}` (Dashboard → Webhooks; the
  `X-Razorpay-Signature` is checked against the raw body; each `X-Razorpay-Event-Id` once)
- Stripe: `https://<api host>/hooks/stripe/{brandId}` (Developers → Webhooks; `Stripe-Signature`
  checked with a 5-minute window; each event id once)

Accepted events start custom workflows triggered by `payment.event` with `{delivery_id,
provider, type, object_id, amount, currency, status}`; customer details are not stored.

## Connectors registered but not built (status: Pending)

Google Ads (needs a developer token approved by Google), YouTube (uploads from unaudited API
projects stay private), Google Maps (billed per call) and an external CRM (not chosen yet). They appear in the integration center as **Pending** with what they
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
| One email, Telegram message or changing website request | another person (`email.send`, `telegram.send`, `website.request`) |
| Registering the Telegram webhook | another person (`telegram.set_webhook`) |
| One SMS, calendar event or payment link | another person (`sms.send`, `calendar.create_event`, `payment_link.create`) |
| One LinkedIn post (connector must be live) | another person (`linkedin.publish`) |

## Checks blocked until credentials exist

Real provider tests for WhatsApp, Meta Graph, Marketing API, Claude, and the fourteen direct
connectors cannot run until the owner stores the credentials above for a brand (and, for Google
and LinkedIn, sets up the OAuth apps). The direct connectors were tested offline (a recording
gateway answering like each provider's documented API) and their network guard was
unit-tested; none has made a real call yet, so none is marked connected or verified. Until then those cards stay **Not configured**
and the readiness report lists them as blocked, not failed.
