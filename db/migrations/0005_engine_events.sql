-- Transactional outbox for workflow-engine events. Services insert in the same transaction
-- as the change that caused the event, so an event exists if and only if the change
-- committed. The worker drains undispatched rows and starts subscribing workflows.
CREATE TABLE engine_events (
  id            bigserial PRIMARY KEY,
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  run_ids       uuid[]
);
CREATE INDEX engine_events_pending ON engine_events (id) WHERE dispatched_at IS NULL;
ALTER TABLE engine_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_events FORCE ROW LEVEL SECURITY;
CREATE POLICY engine_events_isolation ON engine_events
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
GRANT SELECT, INSERT, UPDATE ON engine_events TO mikxx_app;
GRANT USAGE ON SEQUENCE engine_events_id_seq TO mikxx_app;
