-- Mikxx 0009: read-only Meta sync (daily ad spend, account health, Page/IG insights) and
-- Page/Instagram comments received by webhook. Nothing here writes to Meta.

-- Daily ad insights per campaign as Meta reports them (account currency, minor units).
-- external_campaign_id '' = a row Meta returned without a campaign (account level).
CREATE TABLE ad_insights_daily (
  brand_id              uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  channel_account_id    uuid NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  external_campaign_id  text NOT NULL DEFAULT '',
  campaign_name         text,
  day                   date NOT NULL,
  currency              text NOT NULL,
  spend_minor           bigint NOT NULL DEFAULT 0 CHECK (spend_minor >= 0),
  impressions           bigint NOT NULL DEFAULT 0,
  clicks                bigint NOT NULL DEFAULT 0,
  leads                 bigint NOT NULL DEFAULT 0,
  synced_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_account_id, external_campaign_id, day)
);
CREATE INDEX ad_insights_daily_brand_day ON ad_insights_daily (brand_id, day);

-- Health snapshots per connected asset. The latest summary is also kept in
-- channel_accounts.metadata.last_sync / last_error for the setup wizard.
CREATE TABLE channel_health (
  id                  bigserial PRIMARY KEY,
  brand_id            uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  channel_account_id  uuid NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  checked_at          timestamptz NOT NULL DEFAULT now(),
  health              text NOT NULL CHECK (health IN ('ok','restricted','disabled','unknown')),
  fields              jsonb NOT NULL DEFAULT '{}'::jsonb,
  permissions         jsonb,          -- {required, granted, missing, declined, valid, expires_at, type}
  error               jsonb           -- {code, message, at} when the check failed
);
CREATE INDEX channel_health_latest ON channel_health (channel_account_id, checked_at DESC);

-- Daily Page / Instagram insight values (metric names as Meta returns them).
CREATE TABLE social_insights_daily (
  brand_id            uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  channel_account_id  uuid NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  metric              text NOT NULL,
  day                 date NOT NULL,
  value               double precision NOT NULL,
  synced_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_account_id, metric, day)
);
CREATE INDEX social_insights_daily_brand_day ON social_insights_daily (brand_id, day);

-- Comments on the brand's Page / Instagram posts, from webhooks only (no profile lookups).
-- A comment the author deletes keeps its row (idempotency) but loses its text.
CREATE TABLE social_comments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id             uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  platform             text NOT NULL CHECK (platform IN ('facebook','instagram')),
  channel_account_id   uuid NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  external_comment_id  text NOT NULL,
  external_post_id     text,
  parent_comment_id    text,
  author_external_id   text,
  author_name          text,
  text                 text CHECK (char_length(text) <= 2000),
  created_at           timestamptz NOT NULL DEFAULT now(),
  received_at          timestamptz NOT NULL DEFAULT now(),
  edited_at            timestamptz,
  removed_at           timestamptz,
  status               text NOT NULL DEFAULT 'new' CHECK (status IN ('new','seen','replied','hidden')),
  UNIQUE (platform, external_comment_id)
);
CREATE INDEX social_comments_brand ON social_comments (brand_id, status, received_at DESC);

-- One row per sync attempt. Scheduled runs are unique per brand, kind and brand-local day,
-- which makes the daily job idempotent across workers and retries.
CREATE TABLE meta_sync_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('ad_spend','health','insights')),
  trigger      text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual','schedule')),
  local_day    date,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  ok           boolean,
  skipped      text,                   -- reason when nothing was called (disabled, no credential...)
  counts       jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        jsonb
);
CREATE INDEX meta_sync_runs_brand ON meta_sync_runs (brand_id, kind, started_at DESC);
CREATE UNIQUE INDEX meta_sync_runs_scheduled ON meta_sync_runs (brand_id, kind, local_day) WHERE trigger = 'schedule';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ad_insights_daily','channel_health','social_insights_daily','social_comments','meta_sync_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (brand_id = app_current_brand() OR app_is_platform()) '
      'WITH CHECK (brand_id = app_current_brand() OR app_is_platform())', t || '_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO mikxx_app', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON SEQUENCE channel_health_id_seq TO mikxx_app;
