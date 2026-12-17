# Anthropic integration (phase 18)

Claude drafts customer-support replies (WhatsApp) from approved knowledge. Every reply still
passes the escalation rules and the messaging policy before anything is sent; anything the
platform cannot answer safely goes to a person. This page covers keys, models and prices,
budgets, the circuit breaker, usage tracking, knowledge approval and what still needs a real key.

Code: `apps/api/src/ai/` (client, models and prices, errors, client cache),
`apps/api/src/services/ai-support.ts` (per-brand call path), `ai-settings.ts`, `ai-usage.ts`,
`apps/api/src/routes/ai.ts`, migration `db/migrations/0010_ai.sql`, dashboard page `/ai`.

## SDK usage

Official TypeScript SDK `@anthropic-ai/sdk` (installed 1.22.0): `client.beta.messages.parse`
with `betaZodOutputFormat` (structured output), `thinking: {type: "adaptive"}`,
`output_config.effort` always sent (Opus 5.5 defaults to `medium` when unset; the platform
default is `low`), and server-side refusal fallbacks (`betas: ["server-side-fallback-2026-07-01"]`,
`fallbacks: "default"`). `max_tokens` 16000, non-streaming.

The SDK retries 429, 5xx and connection errors twice with backoff (`maxRetries: 2`); each attempt
is bounded by `AI_TIMEOUT_MS` (default 60 s), so a call takes at most about 3 x 60 s.

## Key resolution

For each call, per brand, first match wins:

1. the brand's vault credential: provider `anthropic`, label `default`
   (`POST /v1/brands/:brandId/credentials`, encrypted with the brand-derived key);
2. the platform vault secret `anthropic.api_key` (setup wizard platform item "Anthropic API",
   encrypted with the platform context);
3. the environment variable `ANTHROPIC_API_KEY`.

No key → no call: the conversation goes to a person (`ai_unavailable`, usage outcome `no_key`).
Responses, logs, usage rows and audit entries carry the key **source** (`brand|platform|env|none`)
and the vault **fingerprint** (`…last4 (sha256 prefix)`) only. SDK clients are cached per key,
keyed by a SHA-256 hash of the key; when a brand's resolved key changes (rotation, or a switch
between sources) the old client is dropped, and a 401 drops the client for that key.

## Models and prices

One list: `apps/api/src/ai/models.ts`. USD per million tokens, **cached 2026-11-03 from
Anthropic's model table; verify before launch.**

| Model | ID | Input | Output | Cache read | Offered |
|---|---|---|---|---|---|
| Opus 5.5 (default) | `claude-opus-5-5` | $4 | $20 | $0.20 | always |
| Sonnet 5.5 | `claude-sonnet-5-5` | $2 | $10 | $0.10 | always |
| Haiku 5.5 | `claude-haiku-5-5` | $0.10 ($0.50 above 100K prompt tokens) | $0.50 ($2.50) | $0.01 (0.1x input, derived) | always |
| Fable 5.2 | `claude-fable-5-2` | $8 | $40 | $0.20 | only when the platform owner allows premium models |

Cache writes are priced at 1.25x input (5-minute TTL). Costs shown anywhere in Mikxx are
**estimates** from the token counts the API returned (`usage.input_tokens`, `output_tokens`,
`cache_read_input_tokens`, `cache_creation_input_tokens`) and this table; they are not an invoice.
When a server-side fallback serves the request with a model outside the table, the requested
model's price is used. Fable 5.2 is offered only after a superadmin switches on
`ai.allow_premium_models` (`PUT /v1/admin/ai/settings` or setup item "AI defaults").

## Per-brand settings

`GET/PUT /v1/brands/:brandId/ai` (table `ai_settings`, `version` bumped and audited
`ai.settings_updated` with before/after on every change). Defaults while a brand has no row:
`CLAUDE_MODEL`, `CLAUDE_EFFORT`, `AI_MIN_CONFIDENCE`, `AI_DEFAULT_MONTHLY_BUDGET_USD` (25), no daily cap.

| Field | Values | Applies at once when | Needs approval when |
|---|---|---|---|
| `enabled` | bool | turned off | turned on |
| `model` | allowlist above | cheaper | pricier (input + output price) |
| `effort` | low, medium, high | lower | higher |
| `min_confidence` | 0..1 | raised | lowered (less certain answers reach customers) |
| `monthly_budget_usd` | ≥ 0 | lowered | raised |
| `daily_budget_usd` | ≥ 0 or null (no daily cap) | set or lowered | raised or removed |

A PUT mixing both kinds applies the safe fields now and files one `ai.settings_update` approval
for the rest (202, `approval_id`). Only a person with `brand.manage` can change settings; the
approval is decided by a different person with `approvals.decide` on the brand (brand_admin or
approver) or a superadmin; the executor re-validates the model against the allowlist.

## Budgets

Before each call: month-to-date (UTC) and today's estimated cost from `ai_usage`.

- **Budget 0 or AI disabled**: no call, a person handles it (`ai_unavailable`, outcome `disabled`).
- **≥ monthly cap or ≥ daily cap**: no call; escalation reason **`ai_budget_exceeded`**; usage
  outcome `budget_blocked`; audit `ai.budget_blocked` once per brand per day; nothing is sent to
  the customer and no public event is emitted.
- **Crossing 80%** of the monthly cap: audit `ai.budget_warning` (once, when crossed);
  crossing 100%: `ai.budget_reached`. `GET /ai` shows `budget.state` ok | warning | exceeded | zero.

The check runs before the call, so concurrent calls can overshoot a cap by the cost of the calls
in flight (one support reply at low effort is typically well under $0.05).

## Failure handling and circuit breaker

Errors are classified (`ai/errors.ts`): `auth` (401), `permission` (403), `billing` (402),
`not_found` (404, unknown model), `bad_request`, `rate_limited` (429), `overloaded` (529/503),
`server_error`, `timeout`, `connection`. Every failure hands the conversation to a person
(`ai_unavailable`, details `{error, message (redacted), http_status}`); nothing partial or
invented is ever sent. Refusals and `max_tokens` stops are recorded (`refusal`, `max_tokens`)
and handed over (`model_flagged`).

- **401**: the brand's `anthropic` integration becomes `failing` with a redacted message,
  audit `ai.auth_failed`, cached client dropped.
- **Breaker** (per brand, derived from the `ai_usage` ledger so API and worker agree): 5
  consecutive failed calls within 10 minutes open it for 5 minutes after the latest failure;
  while open, no call is made (outcome `breaker_open`, escalation `ai_unavailable` with
  `breaker: open`). After the cooldown one trial call goes through; success closes it, failure
  re-opens it for another 5 minutes.

## Usage tracking

Every AI decision writes one append-only `ai_usage` row (the app role cannot update or delete):
brand, conversation, message, purpose (`support_reply`, `support_draft`), key source and
fingerprint, model requested and model served, request id, input / output / cache-read /
cache-write tokens, estimated cost (micro-USD), latency, outcome
(`ok|refusal|max_tokens|error|budget_blocked|disabled|breaker_open|no_key`), error code,
whether a fallback served it, the retrieved and the cited knowledge document ids.

- `GET /v1/brands/:brandId/ai/usage?from&to&group=day|model` (analytics.read): totals and series.
- `GET /v1/admin/ai/usage?from&to&group` (superadmin): all brands plus per-brand totals.

## Approved knowledge only

`kb_documents.approved_by / approved_at / last_edited_by_kind` (migration 0010; a check
constraint requires `approved_at` on every published document).

- A signed-in person with `kb.write` publishes directly and is recorded as the approver.
- Machine clients (API keys, MCP, workflow engine) create **drafts** (a requested `published`
  is stored as `draft`, response `review_required: true`); their edits take a published document
  back to draft and clear the approval; they may archive. `POST .../kb/documents/:id/publish`
  is people-only.
- Retrieval for Claude (`searchKb`) reads published documents only. The worker's re-chunk with
  unchanged content keeps a document published.
- Migration 0010 moved to draft any published document whose latest write came from a machine
  client; the remaining published documents were stamped `approved_at = updated_at`.

## Setup wizard

- Brand item **"AI replies"** (`ai`, permission `brand.manage`): status (key source +
  fingerprint, model, budget state, breaker, last test, errors), actions `configure` (enabled,
  model, effort, monthly and daily budget; raising goes to approval) and `test`.
- Platform item **"AI defaults"** (`ai-defaults`): shows env defaults; `configure` toggles premium models.
- The platform key itself is the "Anthropic API" item (store, test, disconnect).

## Connection test

`POST /v1/brands/:brandId/ai/test` (integrations.manage) resolves the key as calls do and runs
`models.retrieve` on the brand's model (shared probe `runAnthropicProbe`). Result goes to the
brand's `anthropic` integration row (`sandbox_verified` / `live_verified` / `failing` /
`not_configured`) with the key source and fingerprint, never the key.

## What needs a real key to verify

Not verified against Anthropic in this environment (tests use injected fakes only):

1. The `models.retrieve` probe on each offered model id with a real key (staging).
2. One real support reply per model: structured output parses, `usage` fields are populated,
   `response.model` reports the served model, `_request_id` is present.
3. Server-side fallback behaviour (`fallbacks: "default"`) and the iteration usage it reports.
4. Real 401 / 429 / 529 handling and retry timing under `AI_TIMEOUT_MS`.
5. That estimated costs match the Anthropic Console's usage for the same period (prices are
   from a cached table).
