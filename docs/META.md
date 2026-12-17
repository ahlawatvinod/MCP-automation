# Meta integration (Phase 16): read-only sync, health, insights and comments

Everything in this document reads from Meta, except one write: subscribing a Page to webhook
fields. That write runs only after a person approves it. Nothing here sends messages, publishes,
hides or replies to comments, pauses campaigns or changes budgets.

Status: **implemented and tested against fakes only.** No call in this phase has been made
against the real Graph API. Field names, metric names and permission requirements below follow
the Graph API v24.0 as we understand it. They stay **unverified** until a staging sync with real
credentials succeeds (see "Verification" at the end).

## What is synced

| Kind | Meta call (gateway) | Stored in | Window |
|---|---|---|---|
| `ad_spend` | `GET act_{id}/insights` level=campaign, time_increment=1, cursor paging (`getAdInsightsDaily`) | `ad_insights_daily` (+ `ad_spend_daily` for campaigns created through Mikxx) | brand-local today and the 3 days before |
| `health` | `GET /{asset}?fields=…` (`getAssetInfo`) + `GET /me/permissions` and `GET /debug_token` (`inspectToken`, once per distinct token) | `channel_health` snapshots (kept 90 days), `channel_accounts.metadata.last_sync` / `last_error` | now |
| `insights` | `GET /{page or ig-user}/insights` metric=…, period=day (`getPageInsights`, `getInstagramInsights`) | `social_insights_daily` | brand-local today and the 3 days before |

Every attempt writes a `meta_sync_runs` row (kind, trigger, ok, skipped reason, counts, errors).

### Ad spend details
- Spend comes from Meta as a decimal string in the ad account's currency. It is stored in minor
  units with Meta's currency offsets: most currencies use 2 decimals, and CLP, COP, CRC, HUF, ISK,
  IDR, JPY, KRW, PYG, TWD and VND use none (the same unit Meta uses for budgets).
- Leads are the `lead` action when present, else `onsite_conversion.lead_grouped`. Never both.
- When a row's campaign id matches `ad_campaigns.external_campaign_id`, it is also upserted into
  `ad_spend_daily`, so `GET /ads/budget` (`month_spent_minor`) and the budget guard see real spend.
- After each sync with data, the API emits `ad.spend_updated` with: `day, since, until, currency,
  spent_day_minor, month_spent_minor, daily_cap_minor, monthly_cap_minor, daily_cap_exceeded,
  monthly_cap_exceeded, other_currency_rows, escalation_ids`. Only spend in the caps' currency is
  compared with the caps. Rows in other currencies are counted in `other_currency_rows`.
- When a day exceeds `daily_cap_minor` or the month to date exceeds `monthly_cap_minor` (a cap of
  0 means no spend is allowed), the API opens one **urgent** inbox item (`escalations`, reason
  `ad_spend_cap_exceeded`). It does this once per day and once per month, and audits it as
  `ads.spend_cap_exceeded`. **Nothing is paused automatically by the sync.** A person pauses with
  `POST /ads/campaigns/:id/pause`, which needs no approval. The catalog workflow MX-084 (Spend Cap
  Guard) can pause, but only if the brand enabled it through the `workflow.enable` approval.

### Health mapping
| Asset | ok | restricted | disabled |
|---|---|---|---|
| ad account (`account_status`) | 1, 201 | 3 unsettled, 7 risk review, 8 pending settlement, 9 grace period | 2, 100, 101, 202 |
| WhatsApp phone (`quality_rating`) | GREEN / YELLOW | RED, FLAGGED | – |
| WABA (`account_review_status`) | APPROVED | PENDING | REJECTED |
| Page | published | `is_published=false` | – |
| lead form (`status`) | ACTIVE | other | ARCHIVED, DELETED |

Any other value maps to `unknown`. When Meta rejects one requested field (code 100), the gateway
retries once with a minimal field set, so a renamed field does not hide the asset's health. A
channel that starts failing, or starts missing permissions, emits `integration.test_failed` once,
not on every daily check.

### Insight metrics
The defaults are `page_post_engagements, page_daily_follows_unique, page_media_view` for Pages and
`reach, follower_count` for Instagram. Meta retired several Page metrics in late 2025 and the IG
`impressions` metric in v22, so these lists are a best guess until a real sync confirms them. If
one metric is invalid, Graph fails the whole request. The sync then retries one metric at a time
and records the rejected ones in `metadata.last_insights_sync.failed_metrics`. To override the
lists for a brand, set `brands.settings.meta_insights = { "page_metrics": [...],
"instagram_metrics": [...] }`. The day stored for each value is the day before its `end_time`.

## Permissions each feature needs (read-only features)

| Asset kind | Required for sync / health | Credential used |
|---|---|---|
| ad_account | `ads_read` | channel credential, else brand `meta_marketing` |
| facebook_page | `pages_read_engagement`, `read_insights`, `pages_manage_metadata` (webhook subscription) | channel credential, else brand `meta_app` |
| instagram_account | `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments` (comment webhooks) | channel credential, else brand `meta_app` |
| whatsapp_phone | `whatsapp_business_messaging`, `whatsapp_business_management` | channel credential, else brand `whatsapp` |
| waba | `whatsapp_business_management` | same |
| lead_form | `leads_retrieval`, `pages_manage_metadata` | channel credential, else brand `meta_app` |

`debug_token` (token validity, expiry, type) needs `META_APP_ID` plus the app secret: the setup
wizard vault value `meta.app_secret` first, else `META_APP_SECRET`. The app token
`<app-id>|<secret>` travels only in the Authorization header. `debug_token` has to receive the
inspected token as the `input_token` query parameter because Meta offers no other way. Graph
errors carry only the path, never the query, and sync errors are redacted before they are stored.

The setup wizard's channel items (`services/setup-items/channels.ts`) check a wider scope list
that also includes write scopes (publishing, ads management). The list above covers only what
Phase 16 needs.

## Schedule
The worker sweep (every 20 s) calls `scheduleDailyMetaSync`. For each active brand with Meta
assets whose local time (`brands.timezone`) is past **02:30** and that has no scheduled run for
that local day yet, it queues one `meta` job (`daily`, jobId `meta-daily-<brand>-<day>`). The job
runs `ad_spend`, `health` and `insights` in turn. A partial unique index on
`meta_sync_runs (brand_id, kind, local_day) WHERE trigger='schedule'` makes each kind run once
per local day across workers and retries. A failed kind can be claimed again: the job throws on
transient Graph errors so BullMQ retries with backoff.

A brand is **skipped** (recorded with `ok=true, skipped=<reason>`, no Meta call) when the
relevant integration's `activation_state` is `disabled` (`meta_marketing` for spend, `meta_graph`
for insights, each channel's own integration for health), when it has no channels, or when it
has no credential.

## Comments (webhooks)
- The comment events handled are `object=page, field=feed, value.item=comment` (verbs `add`,
  `edited`, `remove`) and `object=instagram, field=comments`. The webhook route verifies the
  signature as before. `services/comments.ts` splits the event and resolves the brand through
  `resolve_channel_brand(facebook_page|instagram_account, id)`. The comment is stored in
  `social_comments`, unique per platform and comment id, so a redelivery is a no-op. The API then
  emits `comment.received` with `comment_id, external_comment_id, post_id, platform, channel_id,
  parent_comment_id, text` (500 characters at most), which is what MX-034 and MX-076 need.
- Edits update the stored text. When an author removes a comment, its text is cleared but the row
  is kept. Comments written by the Page or IG account itself are stored as unsupported events and
  not processed. Comments for unknown assets are stored with `unknown_channel` and not processed.
- Data minimisation: comment text is capped at 2000 characters, the author id and name come from
  the payload only (no profile lookups), and nothing is replied, hidden or deleted on Meta.
  `PATCH /social/comments/:id` changes only the local status (`new|seen|replied|hidden`).

### Subscribing a Page (approval-gated write)
`POST /v1/brands/:brandId/meta/webhook-subscriptions {channel_id, fields: ["feed"|"leadgen"]}`
files the approval `meta.subscribe_webhooks`. The approval needs one person other than the
requester. Until a rule is added to `ACTION_RULES`, the fail-closed default applies: high risk,
24 h expiry. The executor checks that the Page is unchanged and the `meta_graph` integration is
not disabled. It then calls `POST /{page-id}/subscribed_apps` once with the Page's credential and
records `metadata.webhook_subscription = {fields, at, approval_id}`. The call needs a **Page
access token** with `pages_manage_metadata`.

Instagram comments arrive through the IG account's linked Page. The owner must also:
1. subscribe that Page (above), and
2. enable the `comments` field of the **Instagram** webhook product in the Meta App Dashboard,
   with the callback URL `https://<api-host>/webhooks/meta` and the verify token from the setup
   wizard.

The app must be in Live mode, or the commenters must have a role on the app, for Meta to deliver
comment webhooks.

## API (all under `/v1/brands/:brandId`)
| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/meta/sync` `{kinds?, since?, until?}` | integrations.manage, people only | runs inline, returns one result per kind |
| GET | `/meta/health` | brand.read | latest snapshot per asset + last run per kind |
| GET | `/meta/insights?from&to&channel_id` | analytics.read | default last 30 days, at most 93 days |
| GET | `/ads/insights?from&to&channel_id` | ads.read | `accounts` (per day), `campaigns`, `totals` per currency |
| GET | `/social/comments?status&platform&channel_id&limit&offset` | social.read | |
| PATCH | `/social/comments/:id` `{status}` | social.write | local status only |
| GET | `/meta/webhook-subscriptions` | brand.read | subscribed fields + pending approval per Page / IG account |
| POST | `/meta/webhook-subscriptions` `{channel_id, fields}` | integrations.manage, people only | 202 + approval id |

Setup wizard: the brand item `meta-sync` (group meta) shows the last run per kind, errors,
missing permissions, comment subscriptions per Page and per-asset health. Its actions are
**Sync now** (all kinds) and **Permissions** (health only). Both run outside the wizard's
transaction.

## Verification still needed (real credentials)
Run these in staging with real, authorised credentials, then record the results:
1. `POST /meta/sync {"kinds":["health"]}` for every connected asset. This confirms the asset
   field names, the health mapping and `/me/permissions` vs `debug_token` for system-user and
   Page tokens.
2. `POST /meta/sync {"kinds":["ad_spend"]}` on an ad account with spend. Compare the totals with
   Ads Manager for the same days, the currency offset and the lead counts.
3. `POST /meta/sync {"kinds":["insights"]}`. Check `failed_metrics`, then adjust the defaults or
   the brand override.
4. One approved `meta.subscribe_webhooks` on a test Page, then a test comment from a tester
   account. This confirms delivery, signature, brand routing and `comment.received`.
5. An Instagram test comment, after the App Dashboard step above.

Until then, none of the Meta integrations may be marked verified because of this phase.
