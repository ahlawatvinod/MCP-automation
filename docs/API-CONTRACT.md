# Mikxx API contract (v1)

The single source of truth for the workers building the API, MCP server, built-in workflow engine and
dashboard. The generated OpenAPI document (`/docs`, `docs/openapi.json`) is authoritative once
built; this file is the plan it must match.

Conventions
- Auth: `Authorization: Bearer <JWT>` (people) or `Bearer mkx_...` (machine keys, brand-scoped).
- Every brand route: `/v1/brands/{brandId}/...`. RLS isolates rows; routes also check permissions.
- Errors: `{ "error": { "code", "message", "details"? } }`. Policy refusals are **422** with
  `code = "policy.<deny_code>"` (e.g. `policy.outside_service_window`).
- Approval-gated actions answer **202** `{ "approval_required": true, "approval_id": "<uuid>" }`.
  Callers poll `GET /v1/brands/{brandId}/approvals/{id}` until `status` is `executed`, `rejected`,
  `expired`, `failed` or `cancelled`.
- Lists: `?limit=&offset=` → `{ "items": [...] }`. Money: integer minor units (`*_minor`).

## Built (foundation)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | /healthz, /readyz | none | readiness shows live_mode, outbound_paused, ai_available |
| POST | /v1/auth/login | none | `{email,password}` → `{token,user}`; 10/min |
| GET | /v1/me | any | principal + memberships |
| GET/POST | /v1/brands | read / superadmin | create seeds integrations (disabled) and zero ad budget |
| GET/PATCH | /v1/brands/{brandId} | brand.read / superadmin | |
| GET/PUT | /v1/brands/{brandId}/members | brand.read / brand.manage | PUT is approval-gated unless superadmin |
| GET/POST/DELETE | /v1/brands/{brandId}/api-keys[/{keyId}] | brand.manage | POST approval-gated unless superadmin; key shown once |
| GET/POST | /v1/admin/users | superadmin | |
| GET | /v1/admin/settings | superadmin | |
| POST | /v1/admin/outbound-pause | superadmin | `{paused}` immediate |
| POST | /v1/admin/live-mode | superadmin | `{enabled, justification}`; on = 2 superadmin approvals |
| GET | /v1/brands/{brandId}/approvals[/{id}] | approvals.read | `?status=&category=` |
| POST | /v1/brands/{brandId}/approvals/{id}/decision | approvals.decide, people only | `{decision: approve\|reject, comment?}` |
| POST | /v1/brands/{brandId}/approvals/{id}/cancel | approvals.request | requester or brand admin |
| GET | /v1/admin/approvals | superadmin | cross-brand queue |
| POST | /v1/admin/approvals/{id}/decision | superadmin | platform-level requests |

## Messaging, webhooks, knowledge, support (worker A)
| Method | Path | Permission | Body / result |
|---|---|---|---|
| GET | /webhooks/meta | none | Meta verify handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`) |
| POST | /webhooks/meta | signature | `X-Hub-Signature-256` over raw body; idempotent on event key; routes by phone_number_id / page id / ad account → brand |
| GET/POST | /v1/brands/{brandId}/contacts | contacts.read / contacts.write | POST `{phone, name?, email?, locale?, tags?, source?}`; phone normalised to E.164 |
| GET/PATCH | /v1/brands/{brandId}/contacts/{id} | contacts.* | includes current consent per channel/purpose |
| POST | /v1/brands/{brandId}/contacts/{id}/consent | consent.write | `{channel, purpose, status: granted\|revoked, source, evidence}`; append-only |
| POST | /v1/brands/{brandId}/contacts/{id}/opt-out | consent.write | global opt-out |
| GET | /v1/brands/{brandId}/conversations | conversations.read | `?status=open\|pending_human\|closed` |
| GET | /v1/brands/{brandId}/conversations/{id} | conversations.read | messages + window_expires_at |
| POST | /v1/brands/{brandId}/conversations/{id}/reply | conversations.reply | `{text}` session message, policy-checked |
| POST | /v1/brands/{brandId}/conversations/{id}/handoff | conversations.reply | `{ai_enabled: bool, assign_to?}` |
| POST | /v1/brands/{brandId}/messages/send | conversations.reply | `{contact_id, kind: session\|template, purpose, text?, template_id?, components?}` → `{message_id, status, decision}`; 422 on policy deny |
| GET | /v1/brands/{brandId}/messages/{id} | conversations.read | |
| GET/POST | /v1/brands/{brandId}/escalations[/{id}/resolve] | conversations.* | |
| GET/POST | /v1/brands/{brandId}/kb/documents | kb.read / kb.write | POST `{title, content, source_url?, tags?}` → chunked |
| GET/PUT/DELETE | /v1/brands/{brandId}/kb/documents/{id} | kb.* | PUT bumps version |
| GET | /v1/brands/{brandId}/kb/search?q= | kb.read | full-text ranked chunks |
| POST | /v1/brands/{brandId}/support/draft-reply | conversations.read | `{conversation_id}` → Claude draft (not sent) |
| GET/POST | /v1/brands/{brandId}/templates | templates.read / templates.write | POST creates DRAFT locally |
| POST | /v1/brands/{brandId}/templates/{id}/submit | templates.write | approval-gated → Meta review |
| POST | /v1/brands/{brandId}/templates/sync | templates.write | pulls statuses from Meta |

## Growth, ads, CRM, integrations, workflows (worker B)
| Method | Path | Permission | Body / result |
|---|---|---|---|
| GET/POST | /v1/brands/{brandId}/campaigns | campaigns.* | POST `{name, template_id, template_params?, audience_filter: {tags?, crm_stage?, min_lead_score?}, scheduled_at?}` → draft |
| GET | /v1/brands/{brandId}/campaigns/{id} | campaigns.read | stats + recipients summary |
| POST | /v1/brands/{brandId}/campaigns/{id}/preview-audience | campaigns.read | `{eligible, excluded: {reason: count}}` after consent/opt-out filtering |
| POST | /v1/brands/{brandId}/campaigns/{id}/request-launch | campaigns.write | 202 approval (`campaign.launch` / `_large`) |
| POST | /v1/brands/{brandId}/campaigns/{id}/pause | campaigns.write | immediate |
| GET/POST | /v1/brands/{brandId}/leads | leads.* | POST `{source, contact: {phone?, email?, name?}, payload?, consent?: {marketing: bool, evidence}}` |
| POST | /v1/brands/{brandId}/leads/{id}/score | leads.write | rule-based score 0-100 |
| PATCH | /v1/brands/{brandId}/contacts/{id}/stage | contacts.write | `{crm_stage}` logs a stage_change activity |
| GET/POST | /v1/brands/{brandId}/contacts/{id}/activities | contacts.* | CRM notes/tasks |
| GET | /v1/brands/{brandId}/crm/pipeline | contacts.read | counts per stage |
| GET/POST | /v1/brands/{brandId}/social/posts | social.* | POST `{channel_account_id, content, media?, scheduled_at?}` draft |
| POST | /v1/brands/{brandId}/social/posts/{id}/request-publish | social.write | 202 approval (`social.publish`) |
| GET/PUT | /v1/brands/{brandId}/ads/budget | ads.read / superadmin via approval | caps in minor units |
| GET/POST | /v1/brands/{brandId}/ads/campaigns | ads.* | POST draft `{ad_account_id, name, objective, daily_budget_minor, targeting?, creative?}` |
| POST | /v1/brands/{brandId}/ads/campaigns/{id}/request-create | ads.write | 202 approval → created PAUSED on Meta |
| POST | /v1/brands/{brandId}/ads/campaigns/{id}/request-activate | ads.write | 202 approval (2 approvers) |
| POST | /v1/brands/{brandId}/ads/campaigns/{id}/request-budget | ads.write | `{daily_budget_minor}` budget guard → 202 or 422 |
| POST | /v1/brands/{brandId}/ads/campaigns/{id}/pause | ads.write | immediate, always allowed |
| GET | /v1/brands/{brandId}/integrations | integrations.manage or brand.read | status per provider (no secrets) |
| POST | /v1/brands/{brandId}/credentials | credentials.manage | `{provider, label?, secret, environment}` → fingerprint only |
| GET | /v1/brands/{brandId}/credentials | credentials.manage | fingerprints only |
| GET/POST/DELETE | /v1/brands/{brandId}/channels[/{id}] | integrations.manage | `{kind, external_id, display_name?, credential_id?, test_recipients?}` |
| POST | /v1/brands/{brandId}/integrations/{provider}/test | integrations.manage | real call (e.g. whoAmI); records result; never fakes success |
| POST | /v1/brands/{brandId}/integrations/{provider}/activate | integrations.manage | `{state: sandbox\|live}`; live needs sandbox_verified + approval |
| GET | /v1/workflows | workflows.read (any signed-in) | catalog: `?phase=&category=` |
| GET | /v1/workflows/{id} | | spec + dependency closure |
| POST | /v1/admin/workflows/sync | superadmin | loads `workflows/dist/catalog.json` |
| GET/PUT | /v1/brands/{brandId}/workflows/{id}/config | workflows.read / workflows.manage | versioned; enabling is approval-gated |
| GET | /v1/brands/{brandId}/workflows/{id}/config/history | workflows.read | |
| POST | /v1/brands/{brandId}/workflow-runs | workflows.run | the engine records `{workflow_id, status, trigger, input, output?, error?}`; checks enabled |
| PATCH | /v1/brands/{brandId}/workflow-runs/{id} | workflows.run | finish a run |
| GET | /v1/brands/{brandId}/workflow-runs | workflows.read | statuses: queued, running, succeeded, failed, blocked, awaiting_approval, waiting, cancelled |
| GET | /v1/brands/{brandId}/workflows | workflows.read | catalog with this brand's enablement |
| POST | /v1/brands/{brandId}/workflows/{id}/run | workflows.run | `{input?}` → 202 `{run_id}`; 409 `workflow.disabled`; executed by the built-in engine in the worker; accepts MX-### and CW-#### |
| GET | /v1/brands/{brandId}/workflow-dashboard | workflows.read | catalog + custom with status, activity, last run, duration, 7-day counts; `?q=&kind=&status=&category=&integration=` |
| GET | /v1/brands/{brandId}/live | workflows.read | text/event-stream `counters` snapshots (PostgreSQL, every 3 s when changed) |
| GET | /v1/workflow-builder/palette | signed-in | API step keys, events, sub-workflows, step types |
| POST | /v1/workflow-builder/validate | signed-in | `{definition}` → `{valid, errors?, steps_text?}` |
| POST | /v1/brands/{brandId}/custom-workflows | workflows.manage | `{name, description?, category?, tags?, definition, change_note?}` → 201 draft v1 (CW-####) |
| GET/PATCH | /v1/brands/{brandId}/custom-workflows/{id} | workflows.read / workflows.manage | detail with versions; a changed definition or name adds a version |
| GET | /v1/brands/{brandId}/custom-workflows/{id}/versions/{version} | workflows.read | one immutable version |
| POST | /v1/brands/{brandId}/custom-workflows/{id}/duplicate | workflows.manage | new draft from the current version |
| POST | /v1/brands/{brandId}/custom-workflows/{id}/enable | workflows.manage | 202 `custom_workflow.enable` approval; 200 for a superadmin in the dashboard |
| POST | /v1/brands/{brandId}/custom-workflows/{id}/disable · /archive | workflows.manage | |
| POST | /v1/brands/{brandId}/custom-workflows/{id}/run | workflows.run | runs the enabled (approved) version |
| GET | /v1/brands/{brandId}/workflow-runs/{id} | workflows.read | run with duration, approval and activity history |
| POST | /v1/brands/{brandId}/workflow-runs/{id}/retry | workflows.run | failed/blocked/cancelled only; same input + `retry_of` |
| POST | /v1/brands/{brandId}/workflow-runs/{id}/approval-request | engine of that run | custom workflow approval step → 202 `workflow.step_approval` |
| GET | /v1/connectors | signed-in | connector registry (implemented and pending) |
| GET | /v1/mcp/tools | signed-in | MCP tool registry: scope, approval actions, input schema, endpoint |
| GET | /v1/brands/{brandId}/integration-center | brand.read | status per connector: not_configured, pending, connected, verified, expired, error, disabled |
| POST | /v1/brands/{brandId}/integrations/{provider}/disconnect | credentials.manage (people) | switch off and delete stored credentials |
| POST | /v1/brands/{brandId}/integrations/{provider}/webhook-test | integrations.manage | local self-test of /webhooks/meta (handshake, signatures) |
| GET | /v1/brands/{brandId}/connectors/{id}/config | brand.read | direct connector (custom_webhook, website_api, smtp, hostinger_email, telegram, gmail, google_calendar, google_drive, google_sheets, google_analytics, linkedin, razorpay, stripe, sms): non-secret settings, inbound URL, OAuth connection state |
| PUT | /v1/brands/{brandId}/connectors/{id}/config | integrations.manage | save settings; a new destination resets a passed test to `configured` |
| POST | /v1/brands/{brandId}/connectors/{id}/send | approvals.request | `{request: {kind: email\|telegram_message\|website_request\|sms\|calendar_event\|linkedin_post\|payment_link, …}}` → 202 approval (`email.send`, `telegram.send`, `website.request`, `sms.send`, `calendar.create_event`, `linkedin.publish`, `payment_link.create`); sandbox: test recipients and test keys only; LinkedIn: live only |
| POST | /v1/brands/{brandId}/connectors/{id}/oauth/start | credentials.manage (people) | Google connectors and linkedin → `{url, expires_at}`; single-use state, 10 minutes; Google adds PKCE S256 |
| GET | /oauth/connectors/callback | state | exchanges the code, stores the token encrypted, → 303 dashboard `/integrations?connected=` or `?oauth_error=` |
| POST | /v1/brands/{brandId}/connectors/google_sheets/append | workflows.run | `{values: [[…]]}` (≤100 rows) → 202 queued; verified + switched on; daily limit |
| POST | /v1/brands/{brandId}/connectors/google_drive/files | workflows.run | `{name, mime_type, content}` (text, ≤256 KB) → 202 queued; daily limit |
| POST | /v1/brands/{brandId}/connectors/google_analytics/report | analytics.read | `{start_date, end_date, metrics, dimensions, limit}` → GA4 runReport rows (read-only) |
| POST | /v1/brands/{brandId}/connectors/custom_webhook/deliver | workflows.run | `{event, data}` → 202 queued signed delivery; dry_run when transport is dry_run; daily limit |
| POST | /v1/brands/{brandId}/connectors/telegram/webhook | integrations.manage | → 202 approval `telegram.set_webhook` |
| GET | /v1/brands/{brandId}/connectors/deliveries | brand.read | `?provider=&direction=&limit=` delivery log (masked targets, no bodies or secrets) |
| POST | /hooks/custom/{brandId} | signature | `X-Mikxx-Timestamp`, `X-Mikxx-Signature: sha256=HMAC(inbound secret, ts + "." + body)`, `X-Mikxx-Delivery`; 5-minute window; replay → duplicate; emits `webhook.received` |
| POST | /hooks/razorpay/{brandId} | signature | `X-Razorpay-Signature` = hex HMAC(webhook secret, raw body); dedupe on `X-Razorpay-Event-Id`; emits `payment.event` (ids, amount, status; no customer data) |
| POST | /hooks/stripe/{brandId} | signature | `Stripe-Signature: t=,v1=` over `t + "." + body`, 5-minute window; dedupe on event id; emits `payment.event` |
| POST | /hooks/telegram/{brandId} | secret token | `X-Telegram-Bot-Api-Secret-Token`; emits `telegram.received`; switched off → 200 and dropped |
| GET | /v1/brands/{brandId}/audit | audit.read | `?action=&limit=` |
| GET | /v1/brands/{brandId}/analytics/summary | analytics.read | messages, consent, leads, campaigns, ads spend, escalations |
| GET | /v1/admin/overview | superadmin | per-brand counts, pending approvals, integration matrix |

## Claude connector, setup, Meta sync, WhatsApp, Anthropic (phases 18–23)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | /.well-known/oauth-authorization-server, /.well-known/openid-configuration | none | AS metadata (issuer = `PUBLIC_BASE_URL`) |
| GET | /.well-known/oauth-protected-resource[/mcp] (MCP host) | none | `resource` = `MCP_PUBLIC_URL`; unauthenticated `/mcp` returns 401 with `resource_metadata` |
| POST | /oauth/register | none | RFC 7591; redirect URIs: claude.ai callback, loopback, `OAUTH_EXTRA_REDIRECT_URIS`; 100/10 min per IP |
| GET | /oauth/authorize | none | PKCE S256 required → 302 to dashboard `/connect?request=` |
| POST | /oauth/token | client | form or JSON; `authorization_code`, `refresh_token` (rotating); 60/min |
| POST | /oauth/revoke | client | RFC 7009 |
| GET | /v1/oauth/scopes | any | grantable scopes |
| GET/POST | /v1/oauth/requests/{id}[/approve\|/deny] | signed-in people | approve `{brand_id, scopes[]}` → `{redirect_to}` |
| GET/DELETE | /v1/me/oauth-grants[/{grantId}] | people | my connected apps |
| GET/DELETE | /v1/brands/{brandId}/oauth-grants[/{grantId}] | brand.manage, people | |
| GET/POST/DELETE | /v1/admin/oauth-clients[/{clientId}] | superadmin | pre-registered clients; secret shown once; disable revokes grants |
| POST | /v1/brands/{brandId}/api-keys | brand.manage | adds `expires_in_days` (1–3650); list adds `expires_at`, `active` |
| GET | /v1/admin/setup | superadmin | platform setup items with masked status |
| POST | /v1/admin/setup/{itemId}/{action} | superadmin | `{input, entryId?}`; actions connect, configure, test, refresh, permissions, disconnect |
| GET | /v1/brands/{brandId}/setup | people (per item permission) | |
| POST | /v1/brands/{brandId}/setup/{itemId}/{action} | people (per item permission) | 202 `{approval_required}` when approval is filed |
| POST | /v1/auth/invite/accept | none | `{token, password ≥ 12}`; 10/min |
| POST | /v1/brands/{brandId}/channels | integrations.manage | additional account of an existing kind → 202 `channel.connect` approval |
| POST | /v1/brands/{brandId}/meta/sync | integrations.manage, people | `{kinds?, since?, until?}` read-only sync now |
| GET | /v1/brands/{brandId}/meta/health | brand.read | asset health, missing permissions, last sync/error |
| GET | /v1/brands/{brandId}/meta/insights | analytics.read | Page/IG daily metrics `?from&to&channel_id` |
| GET | /v1/brands/{brandId}/ads/insights | ads.read | daily spend, impressions, clicks, leads per campaign |
| GET | /v1/brands/{brandId}/ads/budget | ads.read | adds `spent_today_minor` (brand timezone, from insights sync) |
| GET/PATCH | /v1/brands/{brandId}/social/comments[/{id}] | social.read / social.write | local status only (new, seen, replied, hidden) |
| GET/POST | /v1/brands/{brandId}/meta/webhook-subscriptions | brand.read / integrations.manage, people | POST → 202 `meta.subscribe_webhooks` approval |
| POST | /v1/brands/{brandId}/whatsapp/test-message | approvals.request | `{to, template_id\|text, components?, justification?}` → 202 `whatsapp.test_send` approval; test recipients only |
| GET | /v1/brands/{brandId}/whatsapp/status | analytics.read | templates, delivery, consent, failures; numbers masked |
| GET/PUT | /v1/brands/{brandId}/ai | brand.read / brand.manage, people | PUT 200 applied or 202 `ai.settings_update` when spend rises |
| POST | /v1/brands/{brandId}/ai/test | integrations.manage | probe with the brand's key order and model |
| GET | /v1/brands/{brandId}/ai/usage | analytics.read | `?from&to&group=day\|model` |
| GET | /v1/admin/ai/usage; GET/PUT /v1/admin/ai/settings | superadmin | `allow_premium_models` |
| POST | /v1/brands/{brandId}/kb/documents/{id}/publish | kb.write, people | machine-created or machine-edited documents stay drafts until a person publishes |

New approval actions: `channel.connect`, `consent_policy.update`, `superadmin.grant`, `meta.subscribe_webhooks`, `whatsapp.test_send`, `ai.settings_update`. New events: `comment.received`, `ad.spend_updated` (now emitted by the daily sync). Full schemas: `docs/openapi.json`.

## Internal service functions (shared signatures)
- `services/messaging.ts` → `sendMessage(deps, brandId, SendRequest)` and `deliverMessage(deps, {brandId, messageId})`.
- `services/leads.ts` → `ingestMetaLead(deps, brandId, {leadgenId, formId, pageId})`.
- `services/campaigns.ts` → `processCampaignJob(deps, data)`; `services/social.ts` → `processPublishJob(deps, data)`.
- `services/credentials.ts` → vault + channel lookup (built).
