-- Mikxx 0010: Anthropic integration (phase 18).
--  * ai_settings: per-brand model, effort, confidence floor and budgets (versioned; every
--    change is audited; raising spend goes through the approval queue).
--  * ai_usage: one append-only row per AI decision (a Claude call, or a call that was not
--    made because AI was disabled, over budget, the breaker was open or no key resolved).
--    Costs are estimates from token counts and the price table in apps/api/src/ai/models.ts.
--  * kb_documents.approved_by/approved_at: only documents a person approved are published
--    and reach Claude.

CREATE TABLE ai_settings (
  brand_id            uuid PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  enabled             boolean NOT NULL DEFAULT true,
  model               text NOT NULL CHECK (model ~ '^claude-[a-z0-9-]{3,60}$'),
  effort              text NOT NULL CHECK (effort IN ('low','medium','high','xhigh','max')),
  min_confidence      numeric(3,2) NOT NULL CHECK (min_confidence >= 0 AND min_confidence <= 1),
  monthly_budget_usd  numeric(12,2) NOT NULL CHECK (monthly_budget_usd >= 0),
  daily_budget_usd    numeric(12,2) CHECK (daily_budget_usd >= 0),
  version             int NOT NULL DEFAULT 1,
  updated_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_usage (
  id                  bigserial PRIMARY KEY,
  brand_id            uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  conversation_id     uuid REFERENCES conversations(id) ON DELETE SET NULL,
  message_id          uuid REFERENCES messages(id) ON DELETE SET NULL,
  purpose             text NOT NULL CHECK (purpose ~ '^[a-z_]{2,40}$'),
  key_source          text NOT NULL CHECK (key_source IN ('brand','platform','env','none')),
  key_fingerprint     text,
  model_requested     text NOT NULL,
  model_served        text,
  request_id          text,
  input_tokens        int NOT NULL DEFAULT 0,
  output_tokens       int NOT NULL DEFAULT 0,
  cache_read_tokens   int NOT NULL DEFAULT 0,
  cache_write_tokens  int NOT NULL DEFAULT 0,
  cost_micro_usd      bigint NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
  latency_ms          int,
  outcome             text NOT NULL CHECK (outcome IN ('ok','refusal','max_tokens','error','budget_blocked','disabled','breaker_open','no_key')),
  error_code          text,
  fallback_used       boolean NOT NULL DEFAULT false,
  retrieved_doc_ids   uuid[] NOT NULL DEFAULT '{}',
  cited_doc_ids       uuid[] NOT NULL DEFAULT '{}',
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_brand_time ON ai_usage (brand_id, created_at DESC);
CREATE INDEX ai_usage_brand_calls ON ai_usage (brand_id, created_at DESC) WHERE outcome IN ('ok','refusal','max_tokens','error');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_settings','ai_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (brand_id = app_current_brand() OR app_is_platform()) '
      'WITH CHECK (brand_id = app_current_brand() OR app_is_platform())', t || '_isolation', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_settings TO mikxx_app;
-- Usage is a ledger: the app may insert and read, never rewrite it.
GRANT SELECT, INSERT ON ai_usage TO mikxx_app;
REVOKE UPDATE, DELETE ON ai_usage FROM mikxx_app;
GRANT USAGE, SELECT ON SEQUENCE ai_usage_id_seq TO mikxx_app;

-- Knowledge approval ----------------------------------------------------------------------
ALTER TABLE kb_documents
  ADD COLUMN approved_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN approved_at  timestamptz,
  ADD COLUMN last_edited_by_kind text CHECK (last_edited_by_kind IN ('user','api_key','mcp','workflow'));

-- Row-level security applies to the owner too (FORCE): run the data fix in platform context.
SELECT set_config('app.platform', 'on', true);
-- Published documents whose latest write came from a machine client go back to draft until a
-- person publishes them (the worker's reindex keeps content and does not count).
UPDATE kb_documents d SET status = 'draft'
 WHERE d.status = 'published'
   AND (SELECT a.actor_kind FROM audit_log a
         WHERE a.target_type = 'kb_document' AND a.target_id = d.id::text
           AND a.action IN ('kb.document_created','kb.document_updated')
           AND coalesce(a.actor_id, '') <> 'worker:kb.reindex'
         ORDER BY a.created_at DESC, a.id DESC LIMIT 1) IN ('api_key','mcp','workflow');
-- Everything still published was written by a person before this rule existed.
UPDATE kb_documents SET approved_at = updated_at WHERE status = 'published';
ALTER TABLE kb_documents ADD CONSTRAINT kb_documents_published_approved CHECK (status <> 'published' OR approved_at IS NOT NULL);
