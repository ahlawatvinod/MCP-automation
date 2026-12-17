/**
 * Workflow catalog contract shared by the generator (workflows/), the API registry
 * (/v1/workflows) and the dashboard. One spec produces one importable n8n workflow.
 *
 * Rule: n8n workflows never call Meta directly. They call the Mikxx API, which enforces
 * consent, windows, templates, rate limits, budgets, isolation and approvals.
 */
export type IntegrationKey = "whatsapp" | "meta_graph" | "meta_marketing" | "anthropic" | "n8n" | "internal";

/** Honest status of the external integrations a workflow uses (never "complete" without a live test). */
export type IntegrationTestStatus = "not_tested" | "contract_tested" | "sandbox_verified" | "live_verified";

export interface ApiCall {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path template relative to the API base, e.g. /v1/brands/{brandId}/messages/send */
  path: string;
  purpose: string;
}

export interface WorkflowSpec {
  id: string; // MX-001..MX-120 or SW-001..
  name: string;
  kind: "workflow" | "subworkflow";
  phase: number; // 1..17
  category: string;
  version: string; // semver; bump on any behaviour change
  description: string;
  trigger: { type: "webhook" | "cron" | "manual" | "subworkflow" | "event"; detail: string };
  inputs: Record<string, unknown>; // JSON Schema
  outputs: Record<string, unknown>; // JSON Schema
  steps: string[]; // human-readable step list, mirrors the n8n nodes
  api_calls: ApiCall[];
  subworkflows: string[]; // SW-xxx ids executed via Execute Workflow nodes
  depends_on: string[]; // workflows that must exist/run first (MX-/SW-)
  integrations: IntegrationKey[];
  mcp_tools: string[]; // MCP tools that expose or trigger the same capability
  requires_approval: boolean;
  approval_actions: string[]; // ACTION_RULES keys this workflow may request
  default_config: Record<string, unknown>;
  config_schema: Record<string, unknown>; // JSON Schema for per-brand config
}

export interface CatalogEntry extends WorkflowSpec {
  definition_hash: string; // sha256 of the generated n8n JSON
  n8n_file: string; // path relative to repo root
}
