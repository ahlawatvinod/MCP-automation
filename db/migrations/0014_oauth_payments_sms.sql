-- Mikxx 0014: second batch of direct connectors.
--   Google (OAuth 2.0, one grant per service): gmail, google_calendar, google_drive,
--     google_sheets, google_analytics
--   linkedin (OAuth 2.0, member posts)
--   razorpay, stripe (payment links; signed payment webhooks)
--   sms (Twilio Messages API)
-- The refresh/access token of an OAuth connector is stored encrypted in `credentials` like any
-- other secret; the account it belongs to and the granted scopes go in integrations.config.

ALTER TABLE integrations DROP CONSTRAINT integrations_provider_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_provider_check
  CHECK (provider IN ('whatsapp','meta_graph','meta_marketing','anthropic','custom_webhook','website_api','smtp','hostinger_email','telegram',
                      'gmail','google_calendar','google_drive','google_sheets','google_analytics','linkedin','razorpay','stripe','sms'));

ALTER TABLE credentials DROP CONSTRAINT credentials_provider_check;
ALTER TABLE credentials ADD CONSTRAINT credentials_provider_check
  CHECK (provider IN ('meta_app','whatsapp','meta_marketing','anthropic','smtp','custom','custom_webhook','website_api','hostinger_email','telegram',
                      'gmail','google_calendar','google_drive','google_sheets','google_analytics','linkedin','razorpay','stripe','sms'));

ALTER TABLE connector_deliveries DROP CONSTRAINT connector_deliveries_provider_check;
ALTER TABLE connector_deliveries ADD CONSTRAINT connector_deliveries_provider_check
  CHECK (provider IN ('custom_webhook','website_api','smtp','hostinger_email','telegram',
                      'gmail','google_calendar','google_drive','google_sheets','google_analytics','linkedin','razorpay','stripe','sms'));

-- One pending OAuth authorization per row: the browser carries only `id` (the state value);
-- the PKCE verifier stays here. Single use, short-lived; read and deleted in platform context
-- by the callback, which does not know the brand until it finds the row.
CREATE TABLE connector_oauth_states (
  id             text PRIMARY KEY CHECK (length(id) >= 32),
  brand_id       uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider       text NOT NULL CHECK (provider IN ('gmail','google_calendar','google_drive','google_sheets','google_analytics','linkedin')),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_verifier  text NOT NULL,
  scopes         text[] NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL
);
CREATE INDEX connector_oauth_states_expiry ON connector_oauth_states (expires_at);
ALTER TABLE connector_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY connector_oauth_states_isolation ON connector_oauth_states
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
GRANT SELECT, INSERT, DELETE ON connector_oauth_states TO mikxx_app;
