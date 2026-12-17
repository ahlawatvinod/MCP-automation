# Pilot (Mikxx.com) and rollout plan

Mikxx.com is the first brand. Public sending, publishing and ad spend stay off for it until
every go-live gate below passes and two superadmins approve. Other brands follow in cohorts
once the pilot has run cleanly.

`npm run pilot:check` (read-only, `DATABASE_OWNER_URL` and optional `PILOT_BRAND_SLUG`) shows
where the pilot stands. It writes `docs/PILOT-<SLUG>.md` and `reports/pilot-<slug>.json` and
exits with code 2 if any safety hold is broken.

## 1. Set up the pilot brand (no external credentials needed)

1. Deploy staging (docs/DEPLOYMENT.md). Staging forces `OUTBOUND_TRANSPORT=dry_run`.
2. Create the first superadmin and the brand:
   ```bash
   docker compose run --rm -e SEED_ADMIN_EMAIL=… -e SEED_ADMIN_PASSWORD=… \
     -e SEED_BRAND_SLUG=mikxx -e SEED_BRAND_NAME=Mikxx -e SEED_BRAND_URL=https://mikxx.com \
     -e DATABASE_OWNER_URL=… migrate node --import tsx scripts/seed.ts
   ```
   The brand starts with every integration `disabled`, ad caps at 0 and no workflow enabled.
3. In the dashboard **Setup** page (superadmin): invite the second superadmin, set domain and
   server details, and record the brand's consent policy.
4. Load the knowledge base (shipping, returns, hours, products, contact). Machine-created
   documents stay drafts; a person publishes each one.
5. Run `npm run pilot:check`. All safety holds must be ✅.

## 2. Safety holds (always true during the pilot)

| Hold | Enforced by |
|---|---|
| Outbound transport is `dry_run` | env (staging overlay forces it; production deploy refuses `live` without `.deploy/live-approved`) |
| No integration `live` without two-person approval | `integration.activate_live` approval (two superadmins, no self-approval) |
| Ad caps are 0 | `budget.set_caps` approval; spend checks refuse anything above the cap |
| Nothing published, no campaign running, no ad active | `social.publish`, `campaign.launch`, `ads.activate` approvals |
| Outbound workflows off until their integration is live | workflow enable is approval-gated (`workflow.enable`); policy blocks sends while the integration is disabled |
| Test messages only to listed test recipients, only after approval | `whatsapp.test_send` approval |

## 3. Go-live gates (all needed before anything public)

| Gate | Evidence | Who |
|---|---|---|
| Second superadmin exists | users table | owner |
| Consent policy recorded | setup wizard | owner |
| ≥ 5 person-approved KB documents | kb_documents | brand team |
| Approved UTILITY and MARKETING templates | Meta review via template sync | owner + Meta |
| Every workflow passed its automated run | `docs/WORKFLOW-STATUS.md` | engineering |
| Live Meta token, WhatsApp templates, approved test send, real inbound webhook, Claude reply | `npm run verify:integrations` on staging with authorized credentials | owner provides credentials |
| Owner sign-off `pilot_go_live` | `reports/signoffs.json` | owner |

## 4. Pilot workflow waves (Mikxx.com)

Each wave is requested with MX-119 (or the dashboard); every enable is a `workflow.enable`
approval. Move to the next wave only after 7 days without failed runs or unexpected escalations
in the current one.

| Wave | What | Workflows | Needs |
|---|---|---|---|
| 0 | Internal operations, CRM, KB, reports | 78 internal-only workflows (see WORKFLOW-STATUS.md, integrations = internal) | nothing external |
| 1 | Claude assistance (drafts, classification, KB answers) without sending | MX-039, MX-040, MX-110 | Anthropic key, AI budget set |
| 2 | Read-only Meta: insights, ad spend sync, account health, comment intake | MX-016, MX-020, MX-021, MX-034, MX-078, MX-033, MX-084–MX-087 | Meta app + system user token, read permissions |
| 3 | WhatsApp inbound and session replies (support) | MX-019, MX-025–MX-031, MX-050, MX-054–MX-056, MX-068, MX-072, MX-111 | WABA + number, webhook verified, live approval |
| 4 | Templates and marketing campaigns (consented contacts only) | MX-022–MX-024, MX-059, MX-063, MX-066, MX-094 | approved templates, consent policy, campaign approvals |
| 5 | Social publishing | MX-074, MX-076, MX-077 | Page/IG permissions, `social.publish` approvals |
| 6 | Advertising changes and spend | MX-081, MX-082, MX-083, MX-015 | owner-set caps, `ads.*` approvals |

Stop criteria at any wave: an opt-out not honoured, a message outside policy, spend above cap,
a cross-brand data access, or repeated 5xx from the API. Stopping = disable the wave's
workflows and set the integration back to `sandbox`; data stays.

## 5. Rollout to the remaining brands

The brand list, display names and default languages are an owner decision
(DECISIONS-PENDING #8). The plan applies to whichever brands are chosen.

**Per-brand checklist** (each brand has its own Meta assets, tokens, consent policy, KB, templates
and caps; nothing is shared between brands):

1. Brand record via the dashboard (superadmin) — integrations disabled, caps 0.
2. Setup wizard: connect that brand's WABA, number, Pages, Instagram accounts and ad accounts.
   A second account of a kind needs `channel.connect` approval.
3. Consent policy, KB review, templates submitted and approved.
4. `npm run pilot:check` with `PILOT_BRAND_SLUG=<brand>` until all holds are ✅ and gates pass.
5. Waves 0–6 as for the pilot, compressed to 3 days per wave once the pilot finished all waves.

**Cohorts**

| Cohort | Brands | Starts when |
|---|---|---|
| Pilot | Mikxx.com | go-live gates pass |
| 1 | 2 brands | pilot completed wave 3 and ran 14 days with no stop criteria hit |
| 2 | up to 5 brands | cohort 1 completed wave 4 |
| 3+ | the rest, 5 at a time | previous cohort stable for 7 days |

Capacity check before each cohort: worker queue wait under 1 minute at peak, Postgres under 70%
of its memory limit, backups succeeding (the monitor service alerts otherwise).
