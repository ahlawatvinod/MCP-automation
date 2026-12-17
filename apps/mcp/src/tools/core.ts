import { z } from "zod";
import { List, Row } from "../envelope.ts";
import { Id, Limit, Offset, READ, WRITE, defineTool } from "../registry.ts";

/** Brand, integrations, approvals, workflows, analytics and audit: read-only tools. */
export const coreTools = [
  defineTool({
    name: "mikxx_brand_get",
    title: "Get brand",
    area: "brand",
    description: "Profile of the brand this MCP connection is scoped to (name, website, timezone, locale, status). Every other tool acts on this brand only.",
    scope: "brand.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({}),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/brands/{brandId}" }),
  }),
  defineTool({
    name: "mikxx_integrations_status",
    title: "Integration status",
    area: "brand",
    description:
      "Status of WhatsApp, Meta Graph, Meta Marketing and Anthropic for this brand: activation state (disabled/sandbox/live) and test status " +
      "(not_configured/configured/sandbox_verified/live_verified/failing). Never returns secrets. Check this before promising that something can be sent or published.",
    scope: "brand.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({}),
    data: List,
    call: () => ({ method: "GET", path: "/v1/brands/{brandId}/integrations" }),
  }),
  defineTool({
    name: "mikxx_approvals_list",
    title: "List approval requests",
    area: "approvals",
    description:
      "The brand's human approval queue: ad spend, bulk campaigns, publishing, sensitive and administrative actions. Read-only: this server has no tool to approve or reject; only people can decide, in the Mikxx dashboard.",
    scope: "approvals.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({
      status: z.enum(["pending", "approved", "rejected", "expired", "cancelled", "executed", "failed"]).optional().describe("Filter by status"),
      category: z
        .enum(["ad_spend", "bulk_campaign", "publish", "sensitive_action", "admin_change", "integration_activation", "template_submission"])
        .optional()
        .describe("Filter by category"),
      limit: Limit,
      offset: Offset,
    }),
    data: List,
    call: (a) => ({ method: "GET", path: "/v1/brands/{brandId}/approvals", query: a }),
  }),
  defineTool({
    name: "mikxx_approvals_get",
    title: "Get approval request",
    area: "approvals",
    description:
      "One approval request with its votes and result. Use it to follow up on a tool that answered approval_required: status becomes executed, rejected, expired, failed or cancelled. Never retry an action to get around a pending or rejected approval.",
    scope: "approvals.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({ approval_id: Id("Approval request") }),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/brands/{brandId}/approvals/{approval_id}" }),
  }),
  defineTool({
    name: "mikxx_workflows_list",
    title: "List automation workflows",
    area: "workflows",
    description: "The Mikxx catalog of built-in automation workflows (MX-001..MX-120) and reusable sub-workflows (SW-...), with phase, category, version, dependencies and integration status.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({
      phase: z.number().int().min(1).max(17).optional().describe("Development phase 1-17"),
      category: z.string().optional().describe("Category, e.g. support, marketing, ads"),
    }),
    data: List,
    call: (a) => ({ method: "GET", path: "/v1/workflows", query: a }),
  }),
  defineTool({
    name: "mikxx_workflows_get",
    title: "Get workflow",
    area: "workflows",
    description: "One workflow's specification: trigger, input/output schemas, steps, API calls, sub-workflows, dependencies, MCP tools and whether it needs approval.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({ workflow_id: z.string().regex(/^(MX|SW)-\d{3}$/).describe("Workflow id, e.g. MX-014 or SW-002") }),
    data: Row,
    call: () => ({ method: "GET", path: "/v1/workflows/{workflow_id}" }),
  }),
  defineTool({
    name: "mikxx_workflow_runs_list",
    title: "List workflow runs",
    area: "workflows",
    description: "Recent runs of the built-in workflow engine for this brand with status (queued, running, succeeded, failed, blocked, awaiting_approval, waiting, cancelled) and errors.",
    scope: "workflows.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({
      workflow_id: z.string().regex(/^((MX|SW)-\d{3}|CW-\d{4})$/).optional().describe("Only runs of this workflow (MX-…, SW-… or custom CW-…)"),
      status: z.enum(["queued", "running", "succeeded", "failed", "blocked", "awaiting_approval", "waiting", "cancelled"]).optional(),
      limit: Limit,
      offset: Offset,
    }),
    data: List,
    call: (a) => ({ method: "GET", path: "/v1/brands/{brandId}/workflow-runs", query: a }),
  }),
  defineTool({
    name: "mikxx_workflows_run",
    title: "Run a workflow",
    area: "workflows",
    description:
      "Starts one MX catalog workflow or CW custom workflow on the built-in engine for this brand (it must be enabled for the brand). Returns a run id; follow it with mikxx_workflow_run_get. " +
      "Every step goes through the same consent, messaging-window, template, budget and approval rules as any other client: a step that needs approval pauses the run as awaiting_approval until a person decides in the dashboard.",
    scope: "workflows.run",
    approvalActions: [],
    annotations: WRITE,
    input: z.object({
      workflow_id: z.string().regex(/^(MX-\d{3}|CW-\d{4})$/).describe("Workflow id, e.g. MX-014 or CW-0001"),
      input: z.record(z.string(), z.unknown()).optional().describe("Workflow input matching its input schema (see mikxx_workflows_get)"),
    }),
    data: Row,
    call: (a) => ({ method: "POST", path: "/v1/brands/{brandId}/workflows/{workflow_id}/run", body: { input: a.input ?? {} } }),
  }),
  defineTool({
    name: "mikxx_analytics_summary",
    title: "Analytics summary",
    area: "analytics",
    description: "Brand totals: messages by status, consent and opt-outs, leads, campaigns, ad spend and open escalations.",
    scope: "analytics.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({
      from: z.string().datetime({ offset: true }).optional().describe("Start (ISO 8601)"),
      to: z.string().datetime({ offset: true }).optional().describe("End (ISO 8601)"),
    }),
    data: Row,
    call: (a) => ({ method: "GET", path: "/v1/brands/{brandId}/analytics/summary", query: a }),
  }),
  defineTool({
    name: "mikxx_audit_list",
    title: "Audit log",
    area: "analytics",
    description: "Append-only audit trail for this brand: who did what, when (people, workflows, MCP clients, webhooks).",
    scope: "audit.read",
    approvalActions: [],
    annotations: READ,
    input: z.object({ action: z.string().optional().describe("Filter by action, e.g. approval.requested"), limit: Limit }),
    data: List,
    call: (a) => ({ method: "GET", path: "/v1/brands/{brandId}/audit", query: a }),
  }),
];
