-- Mikxx 0006: platform-level encrypted secrets (Meta app secret, platform Anthropic key,
-- webhook verify token, ...). Same AES-256-GCM vault as brand credentials, with the fixed
-- key-derivation context "platform" instead of a brand id. Reachable only in platform
-- context (superadmin requests); never returned to clients, only fingerprints.

CREATE TABLE platform_secrets (
  key              text PRIMARY KEY CHECK (key ~ '^[a-z0-9_.]{2,64}$'),
  ciphertext       bytea NOT NULL,
  iv               bytea NOT NULL,
  auth_tag         bytea NOT NULL,
  key_version      int NOT NULL DEFAULT 1,
  fingerprint      text NOT NULL,
  environment      text NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox','live')),
  updated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_test_at     timestamptz,
  last_test_result jsonb
);

ALTER TABLE platform_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_secrets_platform ON platform_secrets FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());
GRANT SELECT, INSERT, UPDATE, DELETE ON platform_secrets TO mikxx_app;
