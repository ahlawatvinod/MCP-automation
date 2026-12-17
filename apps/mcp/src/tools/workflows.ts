import { z } from "zod";
import { Row } from "../envelope.ts";
import { Id, READ, REQUEST, WRITE, defineTool } from "../registry.ts";

/**
 * Custom workflows through MCP. Anything created or edited here is stored in PostgreSQL and
 * appears in the dashboard at once with its creator ("mcp"), timestamp, version and audit
 * history. Creating and editing never runs anything: a workflow starts as a draft, and only
 * a person can approve enabling it (mikxx_custom_workflow_request_enable).
 */

const CwId = z.string().regex(/^CW-\d{4}$/).describe("Custom workflow id, e.g. CW-0001");

const DEFINITION_HELP =
  "Definition (JSON): {trigger, inputs?, config?, steps}. " +
  'trigger: {"type":"manual"} | {"type":"cron","cron":"0 9 * * 1"} (brand time zone) | {"type":"event","event":"lead.created"}. ' +
  'inputs: {"name":"string!"} (types uuid, string, number, integer, boolean, object, array, date-time; "!" = required). ' +
  "steps (1-50), each one of: " +
  '{"type":"call","api":"<key from mikxx_workflow_builder_palette>","params":{"id":"{{input.contact_id}}"},"query":{...},"body":{...},"label":"…","when":{…}}; ' +
  '{"type":"sub","workflow":"SW-0xx","args":{...}}; {"type":"wait","seconds":3600}; ' +
  '{"type":"approval","label":"Manager approves"} (pauses the run until a person approves); ' +
  '{"type":"set","var":"name","value":…}; {"type":"stop","status":"succeeded|blocked","reason":"…"}. ' +
  'Optional "when": {"path":"last.items.0.status","op":"eq|ne|gt|gte|lt|lte|exists|not_exists|in|contains","value":…} runs the step only if true. ' +
  'Templates: "{{input.x}}", "{{vars.x}}", "{{last.x}}", "{{config.x}}". ' +
  "Every call goes through the platform's consent, 24-hour window, template, budget and approval rules; messages, campaigns, posts and ad changes still need their own approvals.";

export const workflowTools = [
  defineTool({
    name: "mikxx_workflows_dashboard",
    title: "Workflow dashboard",
    area: "workflows",
    description:
      "Every workflow this brand can see (catalog MX/SW and custom CW) with status (draft, disabled, enabled, pending_approval), recent activity (running, succeeded, failed), last run, duration and 7-day counts, plus totals. Same data as the dashboard's Workflows page.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({
      q: z.string().max(100).optional().describe("Search id, name or category"),
      kind: z.enum(["workflow", "subworkflow", "custom"]).optional(),
      status: z.enum(["draft", "disabled", "enabled", "pending_approval", "archived", "running", "succeeded", "failed"]).optional(),
      integration: z.string().max(40).optional().describe("Only workflows using this integration, e.g. whatsapp"),
    }),
    data: Row,
    call: (a) => ({ method: "GET", path: "/v1/brands/{brandId}/workflow-dashboard", query: a }),
  }),
  defineTool({
    name: "mikxx_workflow_builder_palette",
    title: "Workflow building blocks",
    area: "workflows",
    description: "What a custom workflow definition may use: API step keys (with method and path), trigger events, sub-workflows, step types and condition operators.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({}),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/workflow-builder/palette" }),
  }),
  defineTool({
    name: "mikxx_custom_workflow_get",
    title: "Get custom workflow",
    area: "workflows",
    description: "One custom workflow: status, current definition, steps in words, integrations it touches, sensitive steps, who created it and how (dashboard, mcp, api), and every version.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({ workflow_id: CwId }),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/brands/{brandId}/custom-workflows/{workflow_id}" }),
  }),
  defineTool({
    name: "mikxx_workflow_run_get",
    title: "Get workflow run",
    area: "workflows",
    description: "One run: status, input, output, error, attempts, duration, the version it ran, its approval (if any) and its activity history.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({ run_id: Id("Workflow run") }),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/brands/{brandId}/workflow-runs/{run_id}" }),
  }),
  defineTool({
    name: "mikxx_custom_workflow_create",
    title: "Create custom workflow",
    area: "workflows",
    description: `Creates a custom workflow as a draft (version 1). It does not run until a person approves enabling it. ${DEFINITION_HELP}`,
    scope: "workflows.manage",
    approvalActions: [],
    annotations: WRITE,
    input: z.object({
      name: z.string().min(1).max(120),
      description: z.string().max(2000).optional(),
      category: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional().describe("Lower-case category, e.g. support"),
      tags: z.array(z.string().max(30)).max(10).optional(),
      definition: z.record(z.string(), z.unknown()).describe("Workflow definition (see the tool description)"),
      change_note: z.string().max(500).optional(),
    }),
    data: Row,
    call: (a) => ({ method: "POST", path: "/v1/brands/{brandId}/custom-workflows", body: a }),
  }),
  defineTool({
    name: "mikxx_custom_workflow_update",
    title: "Edit custom workflow",
    area: "workflows",
    description:
      "Edits a custom workflow. A changed definition or name adds a new version (history is kept). An enabled workflow keeps running its approved version until the new one is approved.",
    scope: "workflows.manage",
    approvalActions: [],
    annotations: WRITE,
    input: z.object({
      workflow_id: CwId,
      name: z.string().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      category: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional(),
      tags: z.array(z.string().max(30)).max(10).optional(),
      definition: z.record(z.string(), z.unknown()).optional().describe("Full new definition"),
      change_note: z.string().max(500).optional().describe("What changed and why"),
    }),
    data: Row,
    call: ({ workflow_id: _id, ...body }) => ({ method: "PATCH", path: "/v1/brands/{brandId}/custom-workflows/{workflow_id}", body }),
  }),
  defineTool({
    name: "mikxx_custom_workflow_duplicate",
    title: "Duplicate custom workflow",
    area: "workflows",
    description: "Copies a custom workflow's current version into a new draft.",
    scope: "workflows.manage",
    approvalActions: [],
    annotations: WRITE,
    input: z.object({ workflow_id: CwId, name: z.string().min(1).max(120).optional() }),
    data: Row,
    call: ({ name }) => ({ method: "POST", path: "/v1/brands/{brandId}/custom-workflows/{workflow_id}/duplicate", body: { name } }),
  }),
  defineTool({
    name: "mikxx_custom_workflow_request_enable",
    title: "Request enabling a custom workflow",
    area: "workflows",
    description:
      "Asks a person to approve enabling the workflow's current version (approval_required). Nothing runs until someone other than the requester approves it in the dashboard.",
    scope: "workflows.manage",
    approvalActions: ["custom_workflow.enable"],
    annotations: REQUEST,
    input: z.object({ workflow_id: CwId, justification: z.string().max(2000).optional() }),
    data: Row,
    call: ({ justification }) => ({ method: "POST", path: "/v1/brands/{brandId}/custom-workflows/{workflow_id}/enable", body: { justification } }),
  }),
];

