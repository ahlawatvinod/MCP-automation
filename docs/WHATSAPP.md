# WhatsApp integration (Phase 17)

How Mikxx receives and sends WhatsApp messages through the WhatsApp Cloud API, what is proven by
automated tests, and what only a real WhatsApp Business Account (WABA) can confirm.

Status words used below:

- **Built**: the code path exists.
- **Tested here**: an automated test drives it through signed webhooks, the policy-checked send path
  and the worker processors, against the fake Meta gateway. No message leaves the process.
- **Live**: confirmed against a real WABA. **Nothing in this file is live-verified yet.** The live
  checks need the owner's credentials and approvals listed at the end.

Main test file: `tests/integration/whatsapp-e2e.test.ts` (17 tests). Unit tests:
`tests/unit/whatsapp-policy.test.ts`, `tests/unit/policy-messaging.test.ts`. Earlier suites still
cover parts of this: `webhooks`, `messaging`, `support`, `templates`, `campaigns`, `worker`.

## Where things live

| Piece | File |
|---|---|
| Webhook endpoint (verify handshake, `X-Hub-Signature-256` check, store, queue) | `apps/api/src/routes/webhooks.ts` |
| Split, route and process webhook events (messages, statuses, templates) | `apps/api/src/services/inbound.ts` |
| Template webhooks, approval-gated test send, status summary | `apps/api/src/services/whatsapp.ts` |
| Every outbound message (record, policy, deliver, retry, fail) | `apps/api/src/services/messaging.ts` |
| Outbound policy, consent keywords, Meta error handling (pure functions) | `packages/core/src/policy/messaging.ts` |
| Per-brand send rate and throughput cooldown | `apps/worker/src/rate-limit.ts`, `apps/worker/src/processors.ts` |
| Test-message request and status routes | `apps/api/src/routes/whatsapp.ts` |
| Delivery details columns (`messages.status_at`, `messages.delivery`) | `db/migrations/0011_whatsapp.sql` |

## Checklist

### 1. Incoming messages

| Item | Status | Test |
|---|---|---|
| Signed webhook only (HMAC-SHA256 of the raw body with the app secret); 401 otherwise | Built, tested here | `webhooks.test.ts` "POST /webhooks/meta (signature)" |
| Brand found by `phone_number_id` (`channel_accounts`), contact upsert, conversation, message stored | Built, tested here | e2e "customer journey"; `webhooks.test.ts` "stores, routes by phone_number_id…" |
| 24 h window opened from Meta's message timestamp (never later than our clock) | Built, tested here | e2e "customer journey" (reply in window, refused 25 h later) |
| Consent keywords before anything else | Built, tested here | e2e "customer journey"; "recognises brand-configured opt-out keywords" |
| AI or human path, reply queued through the policy | Built, tested here | e2e "customer journey", "human escalation" |
| Media and unsupported types stored and routed to a person | Built, tested here | e2e "stores reactions … routes media and unsupported types to a person" |
| Reactions stored, no reply and no escalation | **Gap fixed**, tested here | same test |
| System messages (e.g. number changed) stored, no reply | **Gap fixed**, tested here | same test |
| Interactive button and list replies answered from their title | Built, tested here | same test |
| Click-to-WhatsApp ad referral kept on the contact (`attributes.first_referral`) and in `message.inbound` | **Gap fixed** (contact attribution), tested here | e2e "keeps the click-to-WhatsApp ad referral…" |
| Duplicates idempotent (event key + unique `wa_message_id`) | Built, tested here | e2e "customer journey" (replayed webhook) |
| Out-of-order delivery: window and conversation clock never move backwards | **Gap fixed** (conversation clock), tested here | e2e "handles out-of-order delivery…" |
| Late STOP cannot override a newer START (consent stamped with the message time) | **Gap fixed**, tested here | same test |
| Unknown `phone_number_id`: stored with `unknown_channel`, not processed | Built, tested here | e2e "stores events for an unknown phone number id…" |

### 2. Approved templates

| Item | Status | Test |
|---|---|---|
| Create DRAFT, request approval, a different person approves, submitted to Meta | Built, tested here | e2e "customer journey"; `templates.test.ts` |
| `message_template_status_update` webhook applied (routed by WABA id = `entry.id`) | **Gap fixed** (was stored, not processed), tested here | e2e "customer journey", "template webhooks" |
| Manual sync (`POST /templates/sync`) | Built, tested here | `templates.test.ts` |
| Only APPROVED templates can be sent; PENDING/REJECTED/PAUSED/DISABLED blocked | Built, tested here | e2e "customer journey" (PENDING refused, APPROVED sent) |
| PAUSED/DISABLED template pauses running campaigns that use it (webhook and manual sync) | **Gap fixed**, tested here | e2e "template webhooks" |
| `template_category_update` (Meta recategorises to MARKETING) changes the stored category, so marketing consent, cap and purpose rules apply | **Gap fixed**, tested here | e2e "template webhooks" |
| `message_template_quality_update` and `FLAGGED` kept in `quality_rating` | **Gap fixed**, tested here | e2e "template webhooks" |
| `REINSTATED` makes the template usable again; events older than the last sync are ignored | **Gap fixed**, tested here | e2e "template webhooks" |

### 3. Outgoing controls

| Item | Status | Test |
|---|---|---|
| Free-form only inside the 24 h window; outside, approved template only | Built, tested here | e2e "customer journey"; `messaging.test.ts` |
| Marketing needs a recorded opt-in with evidence | Built, tested here | `messaging.test.ts`, e2e "outgoing controls" |
| Opt-out blocks every business-initiated message (decision below) | **Changed**, tested here | e2e "customer journey"; `policy-messaging.test.ts` |
| Weekly marketing cap per contact (platform default, brand may only lower it, incl. consent policy settings) | Built + consent settings read, tested here | e2e "sandbox allowlist, platform pause … weekly marketing cap" |
| Sandbox allowlist: only the phone number's `test_recipients` until live | Built, tested here | same test |
| Platform outbound pause (at request and again at delivery) | Built, tested here | same test |
| `live_mode` + `activation_state` decide sandbox vs live; `OUTBOUND_TRANSPORT=dry_run` records without calling Meta | Built, tested here | `messaging.test.ts` "records dry_run…" |
| Per-brand messages per second (Redis fixed window, brand ≤ platform) | Built, tested here | `worker.test.ts`, `worker-rate-limit.test.ts` |
| 130429 throughput: back off 2 s → 60 s (6 attempts) and hold the brand's whole outbound lane | **Gap fixed**, tested here | e2e "a throughput limit (130429) holds the brand's whole lane" |
| 131056 pair rate limit: back off 10 s, 20 s, 40 s, 80 s, then fail (`gave_up`) | **Gap fixed**, tested here | e2e "backs off on Meta's pair rate limit (131056)…" |
| 131048 spam rate limit: back off 15 min → 4 h, 3 attempts, lane held | **Gap fixed**, unit tested | `whatsapp-policy.test.ts` |
| Graph rate limits (4, 17, 32, 613, 80007): back off 5 s → 5 min | Built (now bounded), tested here | `messaging.test.ts` "marks a permanent Graph error as failed…" |
| 131047 re-engagement: failed, `needs_template: true`, `message.failed` emitted | **Gap fixed** (flag + event), tested here | e2e "customer journey" |
| 131026 undeliverable: failed with code and title | Built, tested here | e2e "customer journey" |
| 131050 customer stopped marketing in WhatsApp: failed and marketing consent revoked (`meta_error_131050`) | **Gap fixed**, tested here | e2e "campaign recipients follow delivery" |

Before this phase Meta's 130429/131056/131048 were treated as permanent request errors (the message
failed at once), and a synchronous permanent failure did not emit `message.failed`.

### 4. Delivery status updates

| Item | Status | Test |
|---|---|---|
| sent / delivered / read / failed applied, never backwards (read stays read when delivered arrives late) | Built, tested here | e2e "customer journey"; `webhooks.test.ts` |
| `status_at` = Meta's timestamp of the applied status | **Gap fixed**, tested here | e2e "customer journey" |
| Conversation and pricing facts stored in `messages.delivery` | **Gap fixed**, tested here | e2e "customer journey" |
| Failures keep Meta's code, title and details | **Gap fixed** (top-level code/title), tested here | e2e "customer journey" |
| Status arriving before our own `wa_message_id` write: retried for 10 min, then dropped as `status_unknown_message` | **Gap fixed**, tested here | e2e "a status that arrives before our own send was recorded…" |
| Campaign recipient follows delivery: `queued → sent` on send, `failed` on failure, `skipped` when blocked at delivery | **Gap fixed**, tested here | e2e "campaign recipients follow delivery" |
| `campaign.replied` fires (it needs recipients in `sent`, which never happened before) | **Gap fixed**, tested here | same test |
| Campaign messages still delivered after the campaign is marked `completed` | **Bug fixed** (were blocked as `bulk_requires_approval`), tested here | same test |
| `message.failed` event | Built (sync failures added), tested here | e2e "customer journey" |

Failed statuses that carry a rate-limit code are recorded with `retryable: true` but are **not**
re-sent automatically (the message had already been accepted by Meta). Workflow MX-031 decides on a
single policy-checked resend for transient errors.

### 5. Consent management

| Item | Status | Test |
|---|---|---|
| Append-only `consent_events` with source and evidence (message id, text, time) | Built, tested here | `support.test.ts` "STOP records…", e2e |
| STOP, UNSUBSCRIBE, CANCEL, END, QUIT, OPT OUT; Hindi/Hinglish (बंद करो, बंद, रोकें, band karo, mat bhejo) | Built, tested here | `policy-messaging.test.ts` |
| Brand keywords: `settings.consent.current.opt_out_keywords` (consent policy, setup wizard) and `settings.consent.extra_opt_out_keywords` / `extra_opt_in_keywords` | **Gap fixed**, tested here | e2e "recognises brand-configured opt-out keywords…" |
| START / SUBSCRIBE / UNSTOP / शुरू करो opts back in (evidence kept) | Built, tested here | e2e "customer journey" |
| Brand frequency cap: `settings.marketing_per_contact_per_week`, `settings.consent.current.marketing_per_contact_per_week`, `settings.consent.marketing_frequency_cap_per_week` (lowest wins, never above the platform) | **Gap fixed**, tested here | e2e "… weekly marketing cap" |

**Decisions taken (safe defaults, change only with the owner):**

1. **After opt-out nothing business-initiated is sent**: no marketing, no utility, no authentication
   template, no free-form follow-up. This follows Meta's policy to respect every opt-out request.
   The earlier rule let utility/authentication templates through; that unit-test expectation was
   changed on purpose.
2. **A customer who writes again after opting out** (any message other than START) may get a
   free-form, non-marketing service reply to that message, inside the 24 h window that message
   opened. Templates stay blocked until they send START.
3. **No confirmation message** is sent after STOP or START. Meta does not require one; sending one
   after STOP would itself be a message after an opt-out. If the owner wants a one-line
   confirmation, it should be a single service reply inside the window, approved wording, no
   marketing content.
4. **START is accepted as a marketing opt-in** (the customer typed it on WhatsApp; the message is the
   evidence). If the owner wants double opt-in, the consent policy's `double_opt_in` flag is the
   place to enforce it.
5. Open question for the owner: should **authentication templates (OTP) the customer requested on
   the website** be allowed after a WhatsApp STOP? Currently refused.

### 6. Human escalation

| Item | Status | Test |
|---|---|---|
| Keyword triggers: refund/payment, complaint/legal, safety, "talk to a human" | Built, tested here | e2e "human escalation"; `support.test.ts` |
| Low confidence, model flagged, repeated failures, AI unavailable or over budget | Built, tested here | e2e "a low-confidence answer is not sent…"; `support.test.ts` |
| Media and unsupported messages go to a person | Built, tested here | e2e "stores reactions … unsupported types…" |
| Escalation row + conversation `pending_human`, one open escalation per conversation | Built, tested here | e2e "human escalation" |
| AI stops replying while a person owns the conversation | Built, tested here | same test |
| Resolve with `resume_ai` hands back to the AI | Built, tested here | same test |
| `conversation.escalated` / `escalation.resolved` events | Built, tested here | same test |

### 7. Rate limits

| Item | Status | Test |
|---|---|---|
| Per brand (one phone number per brand today) messages per second, platform default 20 | Built, tested here | `worker.test.ts` |
| Throughput cooldown after 130429 | **Gap fixed**, tested here | e2e, `whatsapp-policy.test.ts` |
| Marketing per contact per week | Built, tested here | `messaging.test.ts`, e2e |
| Campaign pacing: batches of 100, every send through the per-brand limiter | Built | `campaigns.test.ts` |
| API limits: 300 requests/min per IP, login 10/min; webhooks exempt (Meta bursts and retries) | Built (`apps/api/src/app.ts`, `routes/auth.ts`) | no dedicated test |

### 8. Test messages need specific approval

`POST /v1/brands/{brandId}/whatsapp/test-message` `{ to, template_id | text, components?, justification? }`

- Needs `approvals.request` (people and machine clients). Returns **202** with a pending
  `whatsapp.test_send` approval; nothing is queued or stored as a message.
- Refused up front (422) when `to` is not one of the phone number's `test_recipients`, WhatsApp is
  disabled for the brand, outbound is paused, or the template is not APPROVED. One pending request
  per phone number (409).
- Decided by a **different** person with `approvals.decide` (brand admin, approver or superadmin).
  Self-approval is refused (403); machine clients can never decide (403).
- The executor runs once and re-checks everything, then records exactly one outbound message through
  the normal policy (`policy_decision.test_send_approval_id`, `sent_by = system:whatsapp.test_send:<approval>`)
  and queues it. The worker re-checks policy again, honours `OUTBOUND_TRANSPORT=dry_run` and the rate
  limiter. A refusal at execution (paused, window closed for free text, …) marks the approval
  `failed` with the reason and sends nothing.
- In tests the fake gateway records the call; no network is used.

`GET /v1/brands/{brandId}/whatsapp/status` (`analytics.read`): integration state, live mode, pause,
transport, phone numbers (masked test recipients, wizard health fields when present), service-window
counts, last-24 h counts by status, last 10 failures (code, title, reason, `needs_template`; no
bodies), template counts by status and quality, opt-out and consent counts, last 5 test sends.

`scripts/verify-integrations.ts` still sends **only** with `VERIFY_ALLOW_SEND=yes` (plus a phone number
id and the owner's own test recipient). **A live test send is an owner action**: either run that script
with the flag, or use the test-message request above and have a second person approve it.

### 9. Phone number and WABA health

Health, quality rating and messaging limit come from the setup wizard (`gateway.getAssetInfo`,
worker M). The status route only shows what the wizard stored in `channel_accounts.metadata`.
`phone_number_quality_update` and `account_update` webhooks are stored for audit and not processed.

## Meta app configuration

Permissions (system-user token, assigned to the WABA and phone number):

- `whatsapp_business_messaging`: send messages, receive message webhooks
- `whatsapp_business_management`: templates, WABA and phone number details, webhook subscription
- `business_management`: only if assets are read through the Business Manager

Webhook (app dashboard → WhatsApp → Configuration):

- Callback URL: `https://automation.mikxx.com/webhooks/meta` (staging: `https://automation-staging.mikxx.com/webhooks/meta`)
- Verify token: `META_WEBHOOK_VERIFY_TOKEN`; signatures checked with `META_APP_SECRET`
- Fields: **`messages`** (inbound and statuses), **`message_template_status_update`**,
  **`template_category_update`**, **`message_template_quality_update`**. Optional (stored only):
  `phone_number_quality_update`, `account_update`, `account_review_update`.
- The app must also be subscribed to each WABA (`POST /{waba-id}/subscribed_apps`), otherwise no
  events arrive for that WABA.

## Go-live steps

1. Staging: Meta app secret, verify token and the brand's system-user token stored (encrypted) through
   the setup wizard; WABA and phone number channels added; WhatsApp `activation_state = sandbox`.
2. Register the owner's own numbers as `test_recipients`. Keep `OUTBOUND_TRANSPORT=dry_run` until step 4.
3. Subscribe the webhook fields above; confirm the verify handshake and a signed delivery arrive
   (send "hi" from a test phone: the message appears, the AI or a person answers in dry run).
4. Owner approves one live test send (test-message route, second person approves) with
   `OUTBOUND_TRANSPORT=meta`, or runs `npm run verify:integrations` with `VERIFY_ALLOW_SEND=yes`.
   Confirm sent → delivered → read statuses arrive and the template status webhook updates a template.
5. Send STOP and START from the test phone; confirm the opt-out blocks a template and START restores it.
6. `integration.activate_live` (two approvals incl. a superadmin) and `platform.live_mode` (two
   superadmins) only after steps 3-5 pass. Mikxx.com is the pilot brand; others follow the rollout plan.

## What only a real WABA can confirm

- Meta's real webhook payloads for every field above (shapes are taken from Meta's documentation and
  replayed with fakes here), including `pricing`, `conversation` and error objects.
- Real error codes and how often they occur (130429, 131056, 131047, 131026, 131048, 131050), and
  whether Meta returns 131056/130429 synchronously or only in a failed status for this account.
- Template review outcomes, recategorisation and quality events.
- Throughput tier and messaging limit of the phone number.
- That the system-user token has the permissions above and the app is subscribed to the WABA.

## Owner approvals needed

- Credentials: Meta app id/secret, verify token, per-brand system-user token, WABA id, phone number id.
- The list of test recipient numbers (owner's own phones).
- The first live test send (test-message approval by a second person, or `VERIFY_ALLOW_SEND=yes`).
- Each template submission (already approval-gated).
- Sandbox → live for the brand (`integration.activate_live`) and platform live mode.
- Decision 5 above (OTP after STOP) and whether to send a STOP/START confirmation.
