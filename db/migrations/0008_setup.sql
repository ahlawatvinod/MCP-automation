-- Mikxx 0008: setup wizard support.
--  * user_invites: one-time invitation links (second superadmin bootstrap). Only a SHA-256
--    of the token is stored; the plaintext link is shown once to the inviting superadmin.
--  * auth_accept_invite: the public accept step, before any session exists.
--  * brand_set_setting: lets a brand-scoped request write exactly two keys of brands.settings
--    (consent policy and the marketing frequency cap) without platform context.

CREATE TABLE user_invites (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash        text NOT NULL UNIQUE,
  grants_superadmin boolean NOT NULL DEFAULT false,
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  approval_id       uuid,
  expires_at        timestamptz NOT NULL,
  accepted_at       timestamptz,
  revoked_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_invites_user ON user_invites (user_id);

ALTER TABLE user_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY user_invites_platform ON user_invites FOR ALL USING (app_is_platform()) WITH CHECK (app_is_platform());
GRANT SELECT, INSERT, UPDATE, DELETE ON user_invites TO mikxx_app;

-- Accepts an open, unexpired invite: sets the password, activates the (disabled) account and
-- grants superadmin when the invite says so. Returns no row when the token is unusable.
CREATE OR REPLACE FUNCTION auth_accept_invite(p_hash text, p_password_hash text, p_now timestamptz)
RETURNS TABLE (accepted_user uuid, accepted_email citext, accepted_superadmin boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE inv user_invites%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM user_invites i
   WHERE i.token_hash = p_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > p_now
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE user_invites SET accepted_at = p_now WHERE id = inv.id;
  RETURN QUERY
    UPDATE users u SET password_hash = p_password_hash, status = 'active', is_superadmin = (u.is_superadmin OR inv.grants_superadmin)
     WHERE u.id = inv.user_id AND u.status = 'disabled'
     RETURNING u.id, u.email, u.is_superadmin;
END $$;
REVOKE ALL ON FUNCTION auth_accept_invite(text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_accept_invite(text, text, timestamptz) TO mikxx_app;

CREATE OR REPLACE FUNCTION brand_set_setting(p_brand uuid, p_key text, p_value jsonb)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_key NOT IN ('consent', 'marketing_per_contact_per_week') THEN
    RAISE EXCEPTION 'brand setting % is not writable here', p_key;
  END IF;
  IF NOT (app_is_platform() OR p_brand = app_current_brand()) THEN
    RAISE EXCEPTION 'brand context mismatch';
  END IF;
  UPDATE brands SET settings = jsonb_set(settings, ARRAY[p_key], p_value, true) WHERE id = p_brand;
END $$;
REVOKE ALL ON FUNCTION brand_set_setting(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION brand_set_setting(uuid, text, jsonb) TO mikxx_app;
