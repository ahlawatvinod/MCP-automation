# Integration setup wizard

Dashboard → **Setup** (`/setup`, checklist icon in the rail; superadmins see it in the rail, brand
admins reach it from Integrations). Platform items first (superadmins only), then the selected
brand's items. Each card shows a state chip, a one-line summary, masked values, last test / last
sync, granted vs missing permissions, and expandable error details. Actions open a small form
when they need input.

API: `GET /v1/admin/setup`, `POST /v1/admin/setup/{item}/{action}` (superadmin);
`GET /v1/brands/{brandId}/setup`, `POST /v1/brands/{brandId}/setup/{item}/{action}` (signed-in
people holding the item's permission). Body: `{ "input": {...}, "entryId": "..." }`. Machine
clients (API keys, OAuth tokens, workflow engine) are refused on all four. Every action writes a
`setup.action` audit row (item, action, entry, ok, state, approval id) plus the item's own audit
rows. Actions that only file an approval answer `202` with `approval_required: true`.

States: not started · in progress · connected · verified (a real call succeeded) · awaiting
approval · error · blocked. Progress counts connected + verified; "Live safety" is informational.

## What is never shown

Secrets are write-only. They are encrypted with the vault (`platform_secrets` for platform
items, `credentials` per brand) and shown back only as fingerprints (`…cdef (01243307)`: last 4
characters + 8 hex of SHA-256). Ids are masked to the last four characters. Provider error
messages are stored and shown with every known secret replaced by `[redacted]`. Status data is
kept in `platform_settings` under `setup.<item>` and in `channel_accounts.metadata`; neither
ever holds a secret.

The only two plaintext reveals, each exactly once in the action result and never stored:
1. **Webhooks → Generate verify token**: the new token, so you can paste it into Meta.
2. **Second superadmin → Invite** (bootstrap): the invite link (`<dashboard>/invite#token=…`,
   72 h, single use; only a SHA-256 of the token is stored). Through approval, the link is
   returned once to the approving superadmin instead.

## Platform items (superadmin)

| Item | You provide | Actions | Notes |
|---|---|---|---|
| Meta Business Account | Business ID (+ name) | Configure, Test, Refresh, Disconnect | Test/Refresh read the business through the system-user token (read-only). Refresh stores health + fields as last sync. |
| Meta Developer App | App ID, app secret | Configure, Test, Disconnect | Test = `GET /{app-id}` with the app token (`verifyApp`). Shows whether the secret comes from the **vault** or the **env** fallback (`META_APP_SECRET`). The running webhook signature check uses the same effective secret (vault first, env fallback, cached 60 s, cache cleared on change). |
| Meta system user token | System-user access token | Connect, Test, Check permissions, Disconnect | Test = `whoAmI`. Permissions = token inspection vs the full list the platform uses (WhatsApp messaging/management, business_management, pages_show_list, pages_read_engagement, pages_manage_metadata, pages_manage_posts, instagram_basic, instagram_manage_insights, instagram_content_publish, instagram_manage_comments, read_insights, ads_read, ads_management, leads_retrieval); shows granted/missing and expiry. Not "verified" while permissions are missing. |
| Webhooks | Nothing (token is generated) | Generate verify token, Test handshake, Refresh, Remove token | Callback URL = `PUBLIC_BASE_URL/webhooks/meta`. Test runs Meta's GET handshake against our own route in-process (no network). Lists the last event per object/type received. Vault token wins over `META_WEBHOOK_VERIFY_TOKEN`. |
| Anthropic API | API key | Connect, Test, Disconnect | Test = `models.retrieve(CLAUDE_MODEL)`. Vault key wins over `ANTHROPIC_API_KEY`. Model choice, usage and budgets are the separate AI items. |
| Domain and server | Nothing (reads env) | Check now, Refresh | For `PUBLIC_BASE_URL` and `MCP_PUBLIC_URL`: DNS A records, HTTPS `GET /healthz` (5 s timeout), TLS days left. Local or unreachable origins show "not deployed yet". Read-only. |
| Second superadmin | Email + name | Invite, Revoke invite | One superadmin: invite a **new** address directly (bootstrap, audited `superadmin.invite_bootstrap`); promoting an existing account is refused because nobody else could approve it. Two or more: any new superadmin (invite or promotion) is a `superadmin.grant` approval decided by a different superadmin. Done at ≥ 2 active superadmins. |
| Live safety | — | — | Live mode, outbound pause, transport, brands with live integrations. Live mode keeps its own two-person flow (Admin). |

## Brand items

| Item | Permission | You provide | Actions |
|---|---|---|---|
| WhatsApp Business Account, WhatsApp phone number, Facebook Pages, Instagram professional accounts, Meta ad accounts, Lead forms | `integrations.manage` (brand admin, superadmin) | External id, name, and a token: pick a stored brand credential or paste one (stored encrypted); phone numbers also take test recipients | Connect, Refresh all, and per account: Test, Check permissions, Disconnect |
| Consent policy | `brand.manage` (brand admin, superadmin) | Website and lead-form consent wording, the lead-form field key that records marketing consent, double opt-in, extra opt-out keywords, marketing messages per contact per week (≤ platform default) | Set policy / Change |
| Advertising spend limits | `ads.write` | Daily / monthly caps (minor units), max change per step, currency, reason | Request new caps |

Meta assets: Test = read the asset with its own token (or the brand default token for that
provider). Refresh saves `metadata.last_sync = {at, health, fields}` (quality rating, messaging
limit tier, name status for phone numbers; account status, spend cap for ad accounts …). Errors
save `metadata.last_error = {code, message, at}`. Permissions compare the token's scopes with
what that asset kind needs. Disconnect keeps the existing guard (refused while posts or ad
campaigns use the channel).

## What needs approval

| Change | Approval action | Who decides |
|---|---|---|
| Connecting an **additional** account of a kind the brand already has (setup wizard and `POST /v1/brands/{id}/channels`) | `channel.connect` (medium, 1 approver) | Another approver / brand admin / superadmin; the channel is inserted when approved, once. The first account of each kind connects directly. |
| Changing an existing consent policy (the first save applies directly) | `consent_policy.update` (high, 1 approver) | Another approver / brand admin; applied only if the policy is still the version the request was based on. Previous versions are kept (last 25) with who/when. |
| New ad caps | `budget.set_caps` (existing) | A superadmin |
| New superadmin when ≥ 2 exist, or promoting an existing account | `superadmin.grant` (critical, superadmin) | A different superadmin |

Applying a consent policy writes `brands.settings.consent` (versioned) and
`brands.settings.marketing_per_contact_per_week`. The send and campaign policies read the cap
(it can only lower the platform default), and inbound WhatsApp messages treat the extra opt-out
keywords like STOP. Double opt-in is stored but not enforced yet.

## Owner checklist (pilot brand Mikxx)

1. Meta Business Account ID; Meta app ID + app secret; a system-user token with the permissions above.
2. Webhooks: generate the verify token, paste callback URL + token into the Meta app, subscribe the fields.
3. Anthropic API key.
4. Deploy, then Domain and server → Check now.
5. Invite the second superadmin; they open the link and set a password.
6. Brand: connect the WABA, phone number (with test recipients), page, Instagram account, ad account; run Refresh and Check permissions on each.
7. Consent policy, then ad caps (needs a superadmin's approval).
