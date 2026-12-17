-- n8n is replaced by the built-in workflow engine (workflows/engine, run by the worker).
-- The engine calls the API in-process as a short-lived, brand-scoped engine principal, so
-- it needs no stored API key; external automation tools use 'service' keys.

UPDATE api_keys SET client_kind = 'service' WHERE client_kind = 'n8n';
ALTER TABLE api_keys DROP CONSTRAINT api_keys_client_kind_check;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_client_kind_check CHECK (client_kind IN ('mcp','service'));

DELETE FROM integrations WHERE provider = 'n8n';
ALTER TABLE integrations DROP CONSTRAINT integrations_provider_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_provider_check
  CHECK (provider IN ('whatsapp','meta_graph','meta_marketing','anthropic'));

-- n8n credentials have no use without n8n.
DELETE FROM credentials WHERE provider = 'n8n';
ALTER TABLE credentials DROP CONSTRAINT credentials_provider_check;
ALTER TABLE credentials ADD CONSTRAINT credentials_provider_check
  CHECK (provider IN ('meta_app','whatsapp','meta_marketing','anthropic','smtp','custom'));

ALTER TABLE workflows DROP COLUMN n8n_workflow_id;
UPDATE workflows SET build_status = 'built' WHERE build_status = 'imported';
ALTER TABLE workflows DROP CONSTRAINT workflows_build_status_check;
ALTER TABLE workflows ADD CONSTRAINT workflows_build_status_check
  CHECK (build_status IN ('proposed','built','engine_tested','sandbox_tested','live_verified'));

-- Engine run state: resumable after an approval decision or a long wait.
ALTER TABLE workflow_runs DROP CONSTRAINT workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('queued','running','succeeded','failed','blocked','awaiting_approval','waiting','cancelled'));
ALTER TABLE workflow_runs
  ADD COLUMN state         jsonb,
  ADD COLUMN resume_at     timestamptz,
  ADD COLUMN trigger_event text,
  ADD COLUMN attempts      int NOT NULL DEFAULT 0,
  ADD COLUMN definition_hash text;
CREATE INDEX workflow_runs_waiting ON workflow_runs (resume_at) WHERE status = 'waiting';
CREATE INDEX workflow_runs_approval ON workflow_runs (approval_id) WHERE status = 'awaiting_approval';

-- Last cron fire per brand and workflow, so a restart never double-fires a schedule.
CREATE TABLE workflow_schedules (
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  workflow_id  text NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  last_fired   timestamptz NOT NULL,
  PRIMARY KEY (brand_id, workflow_id)
);
ALTER TABLE workflow_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_schedules FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_schedules_isolation ON workflow_schedules
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_schedules TO mikxx_app;
