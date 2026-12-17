-- Mikxx 0007: OAuth 2.1 for the Claude connector (per-user, brand-scoped access to the MCP
-- server) and API key expiry. Only SHA-256 hashes of client secrets, codes and tokens are stored.
--
-- RLS: clients and pending authorization requests are platform infrastructure (platform
-- context only). Codes, grants and tokens belong to one brand (brand_id NOT NULL): a brand
-- admin lists and revokes them in brand context; the OAuth endpoints use platform context.
-- Bearer-token lookup happens before any tenant context exists, so it goes through the
-- SECURITY DEFINER function auth_find_oauth_token, which returns only what authentication needs.

-- API keys: optional expiry ----------------------------------------------------------------
ALTER TABLE api_keys ADD COLUMN expires_at timestamptz;

-- Refuses revoked and expired keys; last_used_at is written at most once a minute.
CREATE OR REPLACE FUNCTION auth_find_api_key(p_hash text)
RETURNS TABLE (id uuid, brand_id uuid, name text, scopes text[], client_kind text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  UPDATE api_keys k SET last_used_at = now()
   WHERE k.key_hash = p_hash AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
     AND (k.last_used_at IS NULL OR k.last_used_at < now() - interval '1 minute');
  RETURN QUERY
    SELECT k.id, k.brand_id, k.name, k.scopes, k.client_kind FROM api_keys k
     WHERE k.key_hash = p_hash AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now());
END $$;

-- OAuth clients (dynamic client registration or created by a superadmin) -------------------
CREATE TABLE oauth_clients (
  client_id                  text PRIMARY KEY,
  name                       text NOT NULL,
  redirect_uris              text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  token_endpoint_auth_method text NOT NULL CHECK (token_endpoint_auth_method IN ('none','client_secret_post','client_secret_basic')),
  secret_hash                text,
  secret_prefix              text,
  created_via                text NOT NULL CHECK (created_via IN ('dcr','admin')),
  created_by                 uuid REFERENCES users(id) ON DELETE SET NULL,
  metadata                   jsonb NOT NULL DEFAULT '{}'::jsonb,
  disabled_at                timestamptz,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  CHECK ((token_endpoint_auth_method = 'none') = (secret_hash IS NULL))
);

-- Pending authorization requests (between /oauth/authorize and the consent decision) -------
CREATE TABLE oauth_auth_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id      text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  state          text,
  code_challenge text NOT NULL,
  scopes         text[] NOT NULL DEFAULT '{}',
  resource       text NOT NULL,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  decided_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_auth_requests_expiry ON oauth_auth_requests (expires_at);

-- Grants: one person's consent for one client on one brand --------------------------------
CREATE TABLE oauth_grants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id     text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  client_name   text NOT NULL,
  scopes        text[] NOT NULL,
  resource      text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  revoke_reason text
);
CREATE INDEX oauth_grants_user ON oauth_grants (user_id) WHERE revoked_at IS NULL;
CREATE INDEX oauth_grants_brand ON oauth_grants (brand_id) WHERE revoked_at IS NULL;
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);

-- Authorization codes: single use, short-lived, PKCE-bound ---------------------------------
CREATE TABLE oauth_codes (
  code_hash      text PRIMARY KEY,
  request_id     uuid NOT NULL REFERENCES oauth_auth_requests(id) ON DELETE CASCADE,
  brand_id       uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  scopes         text[] NOT NULL,
  resource       text NOT NULL,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  grant_id       uuid REFERENCES oauth_grants(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Access and refresh tokens (opaque; hash only) --------------------------------------------
CREATE TABLE oauth_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  text NOT NULL UNIQUE,
  kind        text NOT NULL CHECK (kind IN ('access','refresh')),
  grant_id    uuid NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  replaced_by uuid REFERENCES oauth_tokens(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);

-- Row-level security -----------------------------------------------------------------------
ALTER TABLE oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_clients_platform ON oauth_clients FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());

ALTER TABLE oauth_auth_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_auth_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_auth_requests_platform ON oauth_auth_requests FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());

ALTER TABLE oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_grants_isolation ON oauth_grants
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());

ALTER TABLE oauth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_codes_isolation ON oauth_codes
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());

ALTER TABLE oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_tokens_isolation ON oauth_tokens
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());

GRANT SELECT, INSERT, UPDATE, DELETE ON oauth_clients, oauth_auth_requests, oauth_grants, oauth_codes, oauth_tokens TO mikxx_app;

-- Access-token lookup before tenant context. Returns nothing for unknown, expired or revoked
-- tokens, revoked grants, disabled clients, disabled users and inactive brands. The caller
-- intersects the grant's scopes with the user's current role (role is NULL when the
-- membership was removed). Grant last_used_at is written at most once a minute.
CREATE OR REPLACE FUNCTION auth_find_oauth_token(p_hash text)
RETURNS TABLE (grant_id uuid, user_id uuid, brand_id uuid, client_id text, client_name text, scopes text[],
               resource text, expires_at timestamptz, is_superadmin boolean, role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
    SELECT g.id, g.user_id, g.brand_id, g.client_id, g.client_name, g.scopes, g.resource, t.expires_at, u.is_superadmin, m.role
      FROM oauth_tokens t
      JOIN oauth_grants g ON g.id = t.grant_id
      JOIN oauth_clients c ON c.client_id = g.client_id
      JOIN users u ON u.id = g.user_id
      JOIN brands b ON b.id = g.brand_id
      LEFT JOIN brand_memberships m ON m.user_id = g.user_id AND m.brand_id = g.brand_id
     WHERE t.token_hash = p_hash AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > now()
       AND g.revoked_at IS NULL AND c.disabled_at IS NULL AND u.status = 'active' AND b.status = 'active';
  IF FOUND THEN
    UPDATE oauth_grants g SET last_used_at = now()
     WHERE g.id = (SELECT t.grant_id FROM oauth_tokens t WHERE t.token_hash = p_hash)
       AND (g.last_used_at IS NULL OR g.last_used_at < now() - interval '1 minute');
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION auth_find_oauth_token(text) TO mikxx_app;
