-- Mikxx 0002: credentials, channels, contacts, consent, messaging, knowledge base,
-- CRM, campaigns, social, ads, budgets, approvals, workflows, webhooks.
-- Every table with brand_id gets the same isolation policy at the end of this file.

-- Encrypted credentials vault. Plaintext never reaches the database.
CREATE TABLE credentials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider     text NOT NULL CHECK (provider IN ('meta_app','whatsapp','meta_marketing','anthropic','n8n','smtp','custom')),
  label        text NOT NULL,
  ciphertext   bytea NOT NULL,
  iv           bytea NOT NULL,
  auth_tag     bytea NOT NULL,
  key_version  int NOT NULL DEFAULT 1,
  fingerprint  text NOT NULL,            -- last 4 chars + sha256 prefix, safe to display
  environment  text NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox','live')),
  created_by   uuid REFERENCES users(id),
  rotated_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, provider, label)
);

-- Integration activation state per brand and provider.
CREATE TABLE integrations (
  brand_id          uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider          text NOT NULL CHECK (provider IN ('whatsapp','meta_graph','meta_marketing','anthropic','n8n')),
  activation_state  text NOT NULL DEFAULT 'disabled' CHECK (activation_state IN ('disabled','sandbox','live')),
  status            text NOT NULL DEFAULT 'not_configured'
                    CHECK (status IN ('not_configured','configured','sandbox_verified','live_verified','failing')),
  last_test_at      timestamptz,
  last_test_result  jsonb,
  live_approval_id  uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, provider)
);

-- Channel accounts map Meta identifiers to a brand, which is how webhooks are routed.
CREATE TABLE channel_accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id       uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('waba','whatsapp_phone','facebook_page','instagram_account','ad_account','lead_form')),
  external_id    text NOT NULL,
  display_name   text,
  credential_id  uuid REFERENCES credentials(id) ON DELETE SET NULL,
  metadata       jsonb NOT NULL DEFAULT '{}'::jsonb,
  test_recipients text[] NOT NULL DEFAULT '{}', -- E.164 numbers allowed to receive traffic in sandbox mode
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, external_id)
);

CREATE OR REPLACE FUNCTION resolve_channel_brand(p_kind text, p_external_id text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.brand_id FROM channel_accounts c JOIN brands b ON b.id = c.brand_id
  WHERE c.kind = p_kind AND c.external_id = p_external_id AND b.status = 'active'
$$;

-- Contacts and consent ---------------------------------------------------------
CREATE TABLE contacts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  phone_e164      text CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  wa_id           text,
  email           citext,
  name            text,
  locale          text,
  source          text NOT NULL DEFAULT 'manual',
  tags            text[] NOT NULL DEFAULT '{}',
  crm_stage       text NOT NULL DEFAULT 'new' CHECK (crm_stage IN ('new','contacted','qualified','proposal','won','lost','customer')),
  lead_score      int NOT NULL DEFAULT 0 CHECK (lead_score BETWEEN 0 AND 100),
  owner_user_id   uuid REFERENCES users(id),
  opted_out_at    timestamptz,          -- global opt-out across channels and purposes except legally required transactional
  last_inbound_at timestamptz,          -- drives the WhatsApp 24-hour customer service window
  attributes      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, phone_e164),
  UNIQUE (brand_id, wa_id)
);
CREATE TRIGGER contacts_updated BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Consent is an append-only event log; the latest event per (contact, channel, purpose) wins.
CREATE TABLE consent_events (
  id          bigserial PRIMARY KEY,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  contact_id  uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel     text NOT NULL CHECK (channel IN ('whatsapp','email','sms','messenger','instagram')),
  purpose     text NOT NULL CHECK (purpose IN ('marketing','transactional','support')),
  status      text NOT NULL CHECK (status IN ('granted','revoked')),
  source      text NOT NULL,          -- e.g. website_form, whatsapp_keyword, admin, lead_ad
  evidence    jsonb NOT NULL DEFAULT '{}'::jsonb, -- form id, message id, IP, wording shown
  captured_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_events_lookup ON consent_events (brand_id, contact_id, channel, purpose, captured_at DESC);

CREATE VIEW contact_consent_current WITH (security_invoker = true) AS
  SELECT DISTINCT ON (contact_id, channel, purpose)
    brand_id, contact_id, channel, purpose, status, source, captured_at
  FROM consent_events
  ORDER BY contact_id, channel, purpose, captured_at DESC, id DESC;

-- Conversations, messages, templates -------------------------------------------
CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id         uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel          text NOT NULL DEFAULT 'whatsapp',
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending_human','closed')),
  ai_enabled       boolean NOT NULL DEFAULT true,
  assigned_to      uuid REFERENCES users(id),
  last_message_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_brand_status ON conversations (brand_id, status, last_message_at DESC);

CREATE TABLE message_templates (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id          uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name              text NOT NULL,
  language          text NOT NULL,
  category          text NOT NULL CHECK (category IN ('MARKETING','UTILITY','AUTHENTICATION')),
  status            text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING','APPROVED','REJECTED','PAUSED','DISABLED')),
  components        jsonb NOT NULL DEFAULT '[]'::jsonb,
  meta_template_id  text,
  quality_rating    text,
  synced_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, name, language)
);

CREATE TABLE messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id         uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction        text NOT NULL CHECK (direction IN ('inbound','outbound')),
  kind             text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','template','image','document','audio','video','interactive','reaction','location','system')),
  purpose          text CHECK (purpose IN ('marketing','transactional','support')),
  body             jsonb NOT NULL,
  template_id      uuid REFERENCES message_templates(id),
  wa_message_id    text UNIQUE,
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('received','queued','dry_run','sent','delivered','read','failed','blocked')),
  policy_decision  jsonb,
  error            jsonb,
  sent_by_kind     text CHECK (sent_by_kind IN ('ai','user','workflow','mcp','campaign','system')),
  sent_by_id       text,
  campaign_id      uuid,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation ON messages (conversation_id, created_at);
CREATE INDEX messages_contact_marketing ON messages (brand_id, contact_id, created_at DESC) WHERE purpose = 'marketing';

-- Knowledge base -----------------------------------------------------------------
CREATE TABLE kb_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  title       text NOT NULL,
  source_url  text,
  tags        text[] NOT NULL DEFAULT '{}',
  status      text NOT NULL DEFAULT 'published' CHECK (status IN ('draft','published','archived')),
  version     int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER kb_documents_updated BEFORE UPDATE ON kb_documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE kb_chunks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  document_id  uuid NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  ord          int NOT NULL,
  content      text NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  UNIQUE (document_id, ord)
);
CREATE INDEX kb_chunks_tsv ON kb_chunks USING gin (tsv);

-- Escalations (human handoff) ------------------------------------------------------
CREATE TABLE escalations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id         uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE CASCADE,
  reason           text NOT NULL,
  priority         text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','assigned','resolved')),
  assigned_to      uuid REFERENCES users(id),
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz
);

-- CRM and leads ----------------------------------------------------------------------
CREATE TABLE leads (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  contact_id    uuid REFERENCES contacts(id) ON DELETE SET NULL,
  source        text NOT NULL CHECK (source IN ('meta_lead_ad','website_form','whatsapp','instagram_dm','manual','import')),
  external_id   text,
  form_id       text,
  status        text NOT NULL DEFAULT 'new' CHECK (status IN ('new','enriched','qualified','disqualified','converted')),
  score         int NOT NULL DEFAULT 0 CHECK (score BETWEEN 0 AND 100),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, source, external_id)
);

CREATE TABLE crm_activities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  contact_id  uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('note','call','email','meeting','stage_change','task','message')),
  summary     text NOT NULL,
  due_at      timestamptz,
  done        boolean NOT NULL DEFAULT false,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Approvals ------------------------------------------------------------------------
CREATE TABLE approval_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id            uuid REFERENCES brands(id) ON DELETE CASCADE, -- NULL = platform-level change
  category            text NOT NULL CHECK (category IN ('ad_spend','bulk_campaign','publish','sensitive_action','admin_change','integration_activation','template_submission')),
  action              text NOT NULL,          -- machine name, e.g. ads.set_budget, campaign.launch
  title               text NOT NULL,
  payload             jsonb NOT NULL,
  payload_hash        text NOT NULL,          -- sha256 of canonical payload; execution must match it
  risk                text NOT NULL CHECK (risk IN ('low','medium','high','critical')),
  required_approvals  int NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 3),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','cancelled','executed','failed')),
  requested_by_kind   text NOT NULL CHECK (requested_by_kind IN ('user','workflow','mcp','system','api_key')),
  requested_by_id     text NOT NULL,
  justification       text,
  target_type         text,
  target_id           text,
  expires_at          timestamptz NOT NULL,
  decided_at          timestamptz,
  executed_at         timestamptz,
  result              jsonb,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_queue ON approval_requests (status, created_at) WHERE status = 'pending';

CREATE TABLE approval_decisions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id  uuid NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  brand_id     uuid REFERENCES brands(id) ON DELETE CASCADE,
  decided_by   uuid NOT NULL REFERENCES users(id),
  decision     text NOT NULL CHECK (decision IN ('approve','reject')),
  as_superadmin boolean NOT NULL DEFAULT false, -- decider was a superadmin at decision time
  comment      text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_id, decided_by)
);

-- Campaigns --------------------------------------------------------------------------
CREATE TABLE campaigns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name            text NOT NULL,
  channel         text NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp','email')),
  template_id     uuid REFERENCES message_templates(id),
  template_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  audience_filter jsonb NOT NULL DEFAULT '{}'::jsonb,
  audience_count  int,
  scheduled_at    timestamptz,
  status          text NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','pending_approval','approved','running','paused','completed','rejected','cancelled')),
  approval_id     uuid REFERENCES approval_requests(id),
  stats           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER campaigns_updated BEFORE UPDATE ON campaigns FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE campaign_recipients (
  campaign_id  uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  contact_id   uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','queued','sent','skipped','failed')),
  skip_reason  text,
  message_id   uuid REFERENCES messages(id),
  PRIMARY KEY (campaign_id, contact_id)
);

-- Social publishing ---------------------------------------------------------------------
CREATE TABLE social_posts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id            uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  channel_account_id  uuid NOT NULL REFERENCES channel_accounts(id),
  platform            text NOT NULL CHECK (platform IN ('facebook','instagram')),
  content             text NOT NULL,
  media               jsonb NOT NULL DEFAULT '[]'::jsonb,
  scheduled_at        timestamptz,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','pending_approval','approved','scheduled','published','failed','rejected','cancelled')),
  approval_id         uuid REFERENCES approval_requests(id),
  external_post_id    text,
  error               jsonb,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  published_at        timestamptz
);

-- Advertising -------------------------------------------------------------------------
CREATE TABLE ad_budgets (
  brand_id           uuid PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  currency           text NOT NULL DEFAULT 'INR',
  daily_cap_minor    bigint NOT NULL DEFAULT 0 CHECK (daily_cap_minor >= 0),   -- 0 = no spend allowed
  monthly_cap_minor  bigint NOT NULL DEFAULT 0 CHECK (monthly_cap_minor >= 0),
  per_change_max_pct int NOT NULL DEFAULT 20 CHECK (per_change_max_pct BETWEEN 1 AND 100),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ad_campaigns (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id             uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  ad_account_id        uuid NOT NULL REFERENCES channel_accounts(id),
  name                 text NOT NULL,
  objective            text NOT NULL,
  daily_budget_minor   bigint NOT NULL CHECK (daily_budget_minor >= 0),
  currency             text NOT NULL DEFAULT 'INR',
  targeting            jsonb NOT NULL DEFAULT '{}'::jsonb,
  creative             jsonb NOT NULL DEFAULT '{}'::jsonb,
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft','pending_approval','approved','created_paused','active','paused','rejected','archived','failed')),
  external_campaign_id text,
  approval_id          uuid REFERENCES approval_requests(id),
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER ad_campaigns_updated BEFORE UPDATE ON ad_campaigns FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE ad_spend_daily (
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  ad_campaign_id uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  day          date NOT NULL,
  spend_minor  bigint NOT NULL DEFAULT 0,
  impressions  bigint NOT NULL DEFAULT 0,
  clicks       bigint NOT NULL DEFAULT 0,
  leads        bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (ad_campaign_id, day)
);

-- Workflows ----------------------------------------------------------------------------
-- Global catalog (no brand_id): readable by all, writable only in platform context.
CREATE TABLE workflows (
  id               text PRIMARY KEY CHECK (id ~ '^(MX|SW)-[0-9]{3}$'),
  name             text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('workflow','subworkflow')),
  phase            int NOT NULL CHECK (phase BETWEEN 1 AND 17),
  category         text NOT NULL,
  version          text NOT NULL,
  definition_hash  text NOT NULL,
  depends_on       text[] NOT NULL DEFAULT '{}',
  integrations     text[] NOT NULL DEFAULT '{}',
  mcp_tools        text[] NOT NULL DEFAULT '{}',
  requires_approval boolean NOT NULL DEFAULT false,
  build_status     text NOT NULL DEFAULT 'proposed'
                   CHECK (build_status IN ('proposed','built','imported','sandbox_tested','live_verified')),
  n8n_workflow_id  text,
  spec             jsonb NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workflow_configs (
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  workflow_id   text NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  config        jsonb NOT NULL DEFAULT '{}'::jsonb,
  config_version int NOT NULL DEFAULT 1,
  updated_by    text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, workflow_id)
);

CREATE TABLE workflow_config_history (
  id             bigserial PRIMARY KEY,
  brand_id       uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  workflow_id    text NOT NULL,
  config_version int NOT NULL,
  config         jsonb NOT NULL,
  enabled        boolean NOT NULL,
  changed_by     text,
  changed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workflow_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  workflow_id  text NOT NULL REFERENCES workflows(id),
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','blocked','awaiting_approval')),
  trigger      text,
  input        jsonb,
  output       jsonb,
  error        jsonb,
  approval_id  uuid REFERENCES approval_requests(id),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX workflow_runs_brand ON workflow_runs (brand_id, started_at DESC);

-- Webhooks (idempotent intake) -------------------------------------------------------
CREATE TABLE webhook_events (
  id              bigserial PRIMARY KEY,
  provider        text NOT NULL,
  event_key       text NOT NULL UNIQUE,
  brand_id        uuid REFERENCES brands(id) ON DELETE SET NULL,
  object          text,
  payload         jsonb NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  error           text
);

-- Isolation policies ------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'credentials','integrations','channel_accounts','contacts','consent_events','conversations',
    'message_templates','messages','kb_documents','kb_chunks','escalations','leads','crm_activities',
    'campaigns','campaign_recipients','social_posts','ad_budgets','ad_campaigns','ad_spend_daily',
    'workflow_configs','workflow_config_history','workflow_runs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (brand_id = app_current_brand() OR app_is_platform()) '
      'WITH CHECK (brand_id = app_current_brand() OR app_is_platform())', t || '_isolation', t);
  END LOOP;
END $$;

-- Approvals may be platform-level (brand_id NULL): only platform context sees those.
ALTER TABLE approval_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY approval_requests_isolation ON approval_requests
  USING (app_is_platform() OR (brand_id IS NOT NULL AND brand_id = app_current_brand()))
  WITH CHECK (app_is_platform() OR (brand_id IS NOT NULL AND brand_id = app_current_brand()));

ALTER TABLE approval_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY approval_decisions_isolation ON approval_decisions
  USING (app_is_platform() OR (brand_id IS NOT NULL AND brand_id = app_current_brand()))
  WITH CHECK (app_is_platform() OR (brand_id IS NOT NULL AND brand_id = app_current_brand()));

ALTER TABLE workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflows FORCE ROW LEVEL SECURITY;
CREATE POLICY workflows_read ON workflows FOR SELECT USING (true);
CREATE POLICY workflows_write ON workflows FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());

-- Webhook intake happens before the brand is known; the API reaches this table only
-- through platform context.
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY webhook_events_platform ON webhook_events USING (app_is_platform()) WITH CHECK (app_is_platform());

-- Consent log is append-only like the audit log.
CREATE TRIGGER consent_events_no_update BEFORE UPDATE OR DELETE ON consent_events
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
