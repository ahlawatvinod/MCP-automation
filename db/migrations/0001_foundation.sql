-- Mikxx 0001: foundation, tenancy, identity, audit.
-- Runs as the schema owner (mikxx_owner). The application connects as mikxx_app,
-- which does not own the tables, so row-level security always applies to it.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- Session context helpers. The API sets these with SET LOCAL inside each transaction.
CREATE OR REPLACE FUNCTION app_current_brand() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.brand_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_is_platform() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.platform', true), 'off') = 'on'
$$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Brands (tenants) -------------------------------------------------------------
CREATE TABLE brands (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name            text NOT NULL,
  website_url     text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','archived')),
  timezone        text NOT NULL DEFAULT 'Asia/Kolkata',
  default_locale  text NOT NULL DEFAULT 'en',
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER brands_updated BEFORE UPDATE ON brands FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Users and memberships (identity is global, access is per brand) --------------
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          citext NOT NULL UNIQUE,
  name           text NOT NULL,
  password_hash  text NOT NULL,
  is_superadmin  boolean NOT NULL DEFAULT false,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE brand_memberships (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand_id   uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('brand_admin','approver','marketer','support_agent','viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, brand_id)
);

-- API keys for machine clients (MCP server, n8n). Only a SHA-256 hash is stored.
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid REFERENCES brands(id) ON DELETE CASCADE, -- NULL = platform key
  name         text NOT NULL,
  prefix       text NOT NULL,
  key_hash     text NOT NULL UNIQUE,
  scopes       text[] NOT NULL DEFAULT '{}',
  client_kind  text NOT NULL CHECK (client_kind IN ('mcp','n8n','service')),
  created_by   uuid REFERENCES users(id),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Platform settings (global kill switches) ------------------------------------
CREATE TABLE platform_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_settings (key, value) VALUES
  ('live_mode', 'false'::jsonb),                -- master switch: no real outbound traffic while false
  ('outbound_paused', 'false'::jsonb),          -- emergency stop for all sends
  ('default_rate_limits', '{"wa_messages_per_second": 20, "marketing_per_contact_per_week": 2}'::jsonb);

-- Audit log (append-only) ------------------------------------------------------
CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  brand_id    uuid REFERENCES brands(id) ON DELETE SET NULL,
  actor_kind  text NOT NULL CHECK (actor_kind IN ('user','api_key','workflow','mcp','system','webhook')),
  actor_id    text,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_brand_time ON audit_log (brand_id, created_at DESC);

CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- Row-level security -----------------------------------------------------------
ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE brands FORCE ROW LEVEL SECURITY;
CREATE POLICY brands_isolation ON brands
  USING (id = app_current_brand() OR app_is_platform())
  WITH CHECK (app_is_platform());

ALTER TABLE brand_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_isolation ON brand_memberships
  USING (brand_id = app_current_brand() OR app_is_platform())
  WITH CHECK (app_is_platform());

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY api_keys_isolation ON api_keys
  USING (app_is_platform() OR (brand_id IS NOT NULL AND brand_id = app_current_brand()))
  WITH CHECK (app_is_platform());

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_log FOR SELECT
  USING (app_is_platform() OR brand_id = app_current_brand());
CREATE POLICY audit_insert ON audit_log FOR INSERT
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand() OR brand_id IS NULL);

-- users and platform_settings have no brand column; the app reaches them only in
-- platform context or through the authentication functions below.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_platform ON users USING (app_is_platform()) WITH CHECK (app_is_platform());
CREATE POLICY users_brand_read ON users FOR SELECT
  USING (EXISTS (SELECT 1 FROM brand_memberships m WHERE m.user_id = users.id AND m.brand_id = app_current_brand()));

ALTER TABLE platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY settings_read ON platform_settings FOR SELECT USING (true);
CREATE POLICY settings_write ON platform_settings FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());

-- Authentication lookups that must work before a tenant context exists.
-- SECURITY DEFINER runs as the owner; each returns only what login needs.
CREATE OR REPLACE FUNCTION auth_find_user(p_email text)
RETURNS TABLE (id uuid, email citext, name text, password_hash text, is_superadmin boolean, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, email, name, password_hash, is_superadmin, status FROM users WHERE email = p_email::citext
$$;

CREATE OR REPLACE FUNCTION auth_user_memberships(p_user uuid)
RETURNS TABLE (brand_id uuid, role text, slug text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.brand_id, m.role, b.slug, b.name
  FROM brand_memberships m JOIN brands b ON b.id = m.brand_id
  WHERE m.user_id = p_user AND b.status = 'active'
$$;

CREATE OR REPLACE FUNCTION auth_find_api_key(p_hash text)
RETURNS TABLE (id uuid, brand_id uuid, name text, scopes text[], client_kind text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  UPDATE api_keys SET last_used_at = now()
  WHERE key_hash = p_hash AND revoked_at IS NULL
  RETURNING id, brand_id, name, scopes, client_kind
$$;
