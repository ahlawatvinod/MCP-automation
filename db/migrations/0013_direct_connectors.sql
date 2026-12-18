-- Mikxx 0013: connectors that need no Meta or Google app review: outbound/inbound custom
-- webhooks (HMAC-signed), website APIs, SMTP email (any server, Hostinger preset) and the
-- Telegram Bot API.
--
-- Secrets stay in `credentials` (encrypted). Non-secret settings (SMTP host, webhook URL,
-- test recipients) go in the new integrations.config column, so the dashboard can show them.
-- Every outbound call these connectors make on a brand's behalf, and every inbound delivery
-- they accept, is one row in connector_deliveries: it is the delivery log and the dry-run record.

ALTER TABLE integrations DROP CONSTRAINT integrations_provider_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_provider_check
  CHECK (provider IN ('whatsapp','meta_graph','meta_marketing','anthropic','custom_webhook','website_api','smtp','hostinger_email','telegram'));

ALTER TABLE credentials DROP CONSTRAINT credentials_provider_check;
ALTER TABLE credentials ADD CONSTRAINT credentials_provider_check
  CHECK (provider IN ('meta_app','whatsapp','meta_marketing','anthropic','smtp','custom','custom_webhook','website_api','hostinger_email','telegram'));

ALTER TABLE integrations ADD COLUMN config jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE connector_deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider        text NOT NULL CHECK (provider IN ('custom_webhook','website_api','smtp','hostinger_email','telegram')),
  direction       text NOT NULL CHECK (direction IN ('outbound','inbound')),
  kind            text NOT NULL CHECK (kind ~ '^[a-z_.]{2,40}$'),     -- email, telegram_message, webhook, website_request, telegram_update…
  -- Masked recipient or endpoint (never a full address, token or secret).
  target          text NOT NULL DEFAULT '',
  -- What was sent or received, minus secrets; message bodies are kept short.
  summary         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL CHECK (status IN ('queued','dry_run','sent','failed','blocked','accepted','rejected','duplicate')),
  attempts        int NOT NULL DEFAULT 0,
  response_status int,
  error           text,
  external_id     text,                                               -- provider message id, or the inbound delivery id
  approval_id     uuid REFERENCES approval_requests(id),
  requested_by    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE INDEX connector_deliveries_recent ON connector_deliveries (brand_id, provider, created_at DESC);
-- One accepted inbound delivery per id: a replayed delivery is recorded as a duplicate, not run twice.
CREATE UNIQUE INDEX connector_deliveries_inbound_once ON connector_deliveries (brand_id, provider, external_id)
  WHERE direction = 'inbound' AND status = 'accepted';

ALTER TABLE connector_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY connector_deliveries_isolation ON connector_deliveries
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
GRANT SELECT, INSERT, UPDATE ON connector_deliveries TO mikxx_app;
