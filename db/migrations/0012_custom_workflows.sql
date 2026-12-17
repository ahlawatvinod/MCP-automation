-- Mikxx 0012: custom workflows (created in the dashboard or through MCP), versioned and
-- brand-owned, plus the run columns the workflow dashboard needs.
--
-- Catalog workflows (MX/SW, global, from code) stay in `workflows`. Custom workflows are
-- per brand: CW-0001… numbered within the brand. Every edit is a new immutable version;
-- enabling approves one exact version (enabled_version), and runs always use that version.

CREATE TABLE custom_workflows (
  brand_id            uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  id                  text NOT NULL CHECK (id ~ '^CW-[0-9]{4}$'),
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description         text NOT NULL DEFAULT '',
  category            text NOT NULL DEFAULT 'custom',
  tags                text[] NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','enabled','disabled','archived')),
  current_version     int NOT NULL DEFAULT 1,
  enabled_version     int,
  pending_approval_id uuid REFERENCES approval_requests(id),
  duplicated_from     text,
  created_by          text NOT NULL,
  created_via         text NOT NULL CHECK (created_via IN ('dashboard','mcp','api')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_by          text NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX custom_workflows_status ON custom_workflows (brand_id, status);

CREATE TABLE custom_workflow_versions (
  brand_id        uuid NOT NULL,
  workflow_id     text NOT NULL,
  version         int NOT NULL CHECK (version >= 1),
  definition      jsonb NOT NULL,
  definition_hash text NOT NULL CHECK (definition_hash ~ '^[a-f0-9]{64}$'),
  name            text NOT NULL,
  change_note     text,
  created_by      text NOT NULL,
  created_via     text NOT NULL CHECK (created_via IN ('dashboard','mcp','api')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, workflow_id, version),
  FOREIGN KEY (brand_id, workflow_id) REFERENCES custom_workflows(brand_id, id) ON DELETE CASCADE
);

ALTER TABLE custom_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_workflows FORCE ROW LEVEL SECURITY;
CREATE POLICY custom_workflows_isolation ON custom_workflows
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
ALTER TABLE custom_workflow_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_workflow_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY custom_workflow_versions_isolation ON custom_workflow_versions
  USING (app_is_platform() OR brand_id = app_current_brand())
  WITH CHECK (app_is_platform() OR brand_id = app_current_brand());
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_workflows TO mikxx_app;
-- Versions are history: the app may add them, never change or remove them.
GRANT SELECT, INSERT ON custom_workflow_versions TO mikxx_app;
REVOKE UPDATE, DELETE ON custom_workflow_versions FROM mikxx_app;

-- Runs and schedules may now belong to a custom workflow, which is not in `workflows`.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_workflow_id_fkey;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_workflow_id_format CHECK (workflow_id ~ '^((MX|SW)-[0-9]{3}|CW-[0-9]{4})$');
ALTER TABLE workflow_runs ADD COLUMN workflow_version int;
ALTER TABLE workflow_runs ADD COLUMN started_by text;
CREATE INDEX workflow_runs_workflow ON workflow_runs (brand_id, workflow_id, started_at DESC);
ALTER TABLE workflow_schedules DROP CONSTRAINT IF EXISTS workflow_schedules_workflow_id_fkey;
