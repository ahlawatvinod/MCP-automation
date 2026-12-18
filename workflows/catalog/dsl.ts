import type { ApiCall, IntegrationKey, WorkflowSpec } from "@mikxx/core";
import { API, type ApiKey } from "./api.ts";
import type { McpTool } from "./tools.ts";

/**
 * Authoring language for the Mikxx workflow catalog. Each definition lists its flow in
 * order; the built-in engine (workflows/engine) executes that flow, and the same flow
 * produces the spec's steps, api_calls and subworkflows, so docs and behaviour cannot drift.
 * Step logic is plain TypeScript: there are no expression languages or embedded scripts.
 */

/** Context every step function receives. Everything but now() is JSON-serialisable. */
export interface Ctx {
  brandId: string;
  /** The top-level workflow being run (sub-workflows see their caller's id). */
  workflowId: string;
  runId?: string;
  input: Record<string, any>;
  /** default_config merged with the brand's config loaded by SW-014. */
  config: Record<string, any>;
  /** Scratch space for the workflow (survives waits and approvals). */
  vars: Record<string, any>;
  /** Result of the previous step. */
  last: any;
  /** Step results keyed by step index, by API key for calls and by SW id for sub-workflows. */
  results: Record<string, any>;
  now(): Date;
}

export type Fn<T> = (ctx: Ctx) => T | Promise<T>;
export interface CallArgs {
  params?: { id?: string | null };
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
}

/** Engine-maintained roles of the prelude/epilogue sub-workflows. */
export type SubRole = "context" | "config" | "runStart" | "runFinish";

export type CallItem = { t: "call"; api: ApiKey; purpose: string; args?: Fn<CallArgs> };
export type SubItem = { t: "sub"; id: string; purpose: string; args?: Fn<Record<string, unknown>>; role?: SubRole };
export type CodeItem = { t: "code"; text: string; fn: Fn<unknown> };
export type WaitItem = { t: "wait"; seconds: number; purpose: string; secondsFn?: Fn<number> };
export type Leaf = CallItem | SubItem | CodeItem | WaitItem;
export type GateItem = { t: "gate"; purpose: string; approvalId?: Fn<string | undefined | null> };
export type BranchItem = { t: "branch"; condition: string; when: Fn<boolean>; then: Leaf };
export type EachItem = { t: "each"; purpose: string; items: Fn<unknown[]>; do: CallItem | SubItem; pauseMs?: number };

export type FlowItem =
  | Leaf
  /** If an approval is pending (a 202 from an earlier call, or approvalId()), stop as awaiting_approval until it is decided. */
  | GateItem
  /** If when(ctx): run one step, then continue. */
  | BranchItem
  /** Run one call or sub-workflow per element (as ctx.vars.item); last becomes the list of results. */
  | EachItem;

export type Trigger = WorkflowSpec["trigger"];

/** Machine names of the platform events that start workflows (dispatched by the API/worker). */
export const EVENT_NAMES = [
  "message.inbound",
  "message.failed",
  "lead.created",
  "lead.scored",
  "leadgen.received",
  "comment.received",
  "approval.decided",
  "conversation.escalated",
  "escalation.resolved",
  "template.status_changed",
  "campaign.completed",
  "campaign.replied",
  "social.published",
  "social.publish_failed",
  "ad.spend_updated",
  "integration.test_failed",
  "contact.stage_changed",
  "deploy.completed",
  "webhook.received",
  "telegram.received",
  "payment.event",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];
/** Events from a brand's own systems: only that brand's custom workflows subscribe to them. */
export const CUSTOM_ONLY_EVENTS: readonly EventName[] = ["webhook.received", "telegram.received", "payment.event"];

export interface Def {
  id: string;
  name: string;
  phase: number;
  category: string;
  description: string;
  trigger: Trigger;
  flow: FlowItem[];
  inputs?: Record<string, string>; // name -> type; trailing ! = required. "uuid!", "string", "enum:a|b"
  outputs?: Record<string, string>;
  integrations: IntegrationKey[];
  mcp?: McpTool[];
  approvals?: string[];
  depends?: string[];
  config?: Record<string, unknown>;
  version?: string;
  /** This sub-workflow is the engine's error handler (run after a failure). */
  errorHandler?: boolean;
}

/** Sub-workflow the engine runs after any MX failure. */
export const ERROR_HANDLER = "SW-004";

// Builders ------------------------------------------------------------------------------
export const call = (api: ApiKey, purpose: string, args?: Fn<CallArgs>): CallItem => ({ t: "call", api, purpose, args });
export const sub = (id: string, purpose: string, args?: Fn<Record<string, unknown>>): SubItem => ({ t: "sub", id, purpose, args });
export const code = (text: string, fn: Fn<unknown>): CodeItem => ({ t: "code", text, fn });
export const gate = (purpose = "Wait for the human decision on the approval request", approvalId?: Fn<string | undefined | null>): GateItem => ({ t: "gate", purpose, approvalId });
export const branch = (condition: string, when: Fn<boolean>, then: Leaf): BranchItem => ({ t: "branch", condition, when, then });
export const wait = (seconds: number, purpose: string, secondsFn?: Fn<number>): WaitItem => ({ t: "wait", seconds, purpose, secondsFn });
export const each = (purpose: string, items: Fn<unknown[]>, step: CallItem | SubItem, pauseMs?: number): EachItem => ({ t: "each", purpose, items, do: step, pauseMs });

export const cron = (expr: string): Trigger => ({ type: "cron", detail: expr });
export const manual = (detail = "Run from the Mikxx dashboard, the run endpoint or an MCP client"): Trigger => ({ type: "manual", detail });
export const webhook = (detail: string): Trigger => ({ type: "webhook", detail });
export const event = (name: EventName): Trigger => ({ type: "event", detail: name });
export const subTrigger = (detail = "Run by other workflows as a sub-workflow"): Trigger => ({ type: "subworkflow", detail });

/** Sub-workflows the engine runs around every MX workflow. */
export const PRELUDE = ["SW-001", "SW-014", "SW-002"] as const;
export const EPILOGUE = ["SW-003"] as const;

export function expandFlow(def: Def): FlowItem[] {
  if (!def.id.startsWith("MX-")) return def.flow;
  return [
    { t: "sub", id: "SW-001", purpose: "Resolve brand context and integration states", role: "context", args: () => ({}) },
    { t: "sub", id: "SW-014", purpose: "Load this workflow's brand config; stop if disabled", role: "config", args: (c) => ({ workflow_id: c.workflowId }) },
    { t: "sub", id: "SW-002", purpose: "Mark the run running (create it when the host did not)", role: "runStart", args: (c) => ({ workflow_id: c.workflowId, trigger: c.vars.trigger ?? "manual", input: c.input }) },
    ...def.flow,
    { t: "sub", id: "SW-003", purpose: "Record workflow run finish", role: "runFinish", args: (c) => ({ run_id: c.runId, status: "succeeded", output: c.last ?? {} }) },
  ];
}

// Spec conversion ---------------------------------------------------------------------------
function typeSchema(t: string): Record<string, unknown> {
  const base = t.replace(/!$/, "");
  switch (base) {
    case "uuid":
      return { type: "string", format: "uuid" };
    case "date-time":
      return { type: "string", format: "date-time" };
    case "number":
    case "integer":
    case "boolean":
    case "string":
    case "object":
    case "array":
      return { type: base };
    case "string[]":
      return { type: "array", items: { type: "string" } };
    default:
      if (base.startsWith("enum:")) return { type: "string", enum: base.slice(5).split("|") };
      throw new Error(`Unknown field type ${t}`);
  }
}

export function objectSchema(fields: Record<string, string>): Record<string, unknown> {
  const required = Object.entries(fields).filter(([, t]) => t.endsWith("!")).map(([k]) => k);
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(fields).map(([k, t]) => [k, typeSchema(t)])),
    required,
    additionalProperties: true,
  };
}

export function configSchema(defaults: Record<string, unknown>): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (Array.isArray(v)) props[k] = { type: "array", default: v };
    else if (v === null) props[k] = { type: ["string", "null"], default: null };
    else if (typeof v === "object") props[k] = { type: "object", default: v };
    else props[k] = { type: typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v, default: v };
  }
  return { type: "object", properties: props, additionalProperties: false };
}

export function describe(item: FlowItem): string {
  switch (item.t) {
    case "call":
      return `${API[item.api].method} ${API[item.api].path} — ${item.purpose}`;
    case "sub":
      return `${item.id}: ${item.purpose}`;
    case "code":
      return item.text;
    case "gate":
      return `Approval gate — ${item.purpose}`;
    case "branch":
      return `If ${item.condition}: ${describe(item.then)}`;
    case "each":
      return `For each ${item.purpose}: ${describe(item.do)}`;
    case "wait":
      return item.secondsFn ? `Wait (computed) — ${item.purpose}` : `Wait ${item.seconds}s — ${item.purpose}`;
  }
}

/** Every step of a flow, nested steps included. */
export function walk(flow: FlowItem[]): FlowItem[] {
  const out: FlowItem[] = [];
  const visit = (i: FlowItem) => {
    out.push(i);
    if (i.t === "branch") visit(i.then);
    if (i.t === "each") visit(i.do);
  };
  flow.forEach(visit);
  return out;
}

function collect(flow: FlowItem[]): { calls: ApiCall[]; subs: string[] } {
  const calls: ApiCall[] = [];
  const subs: string[] = [];
  for (const i of walk(flow)) {
    if (i.t === "call") calls.push({ ...API[i.api], purpose: i.purpose });
    if (i.t === "sub") subs.push(i.id);
  }
  return { calls, subs: [...new Set(subs)] };
}

export function toSpec(def: Def): WorkflowSpec {
  const flow = expandFlow(def);
  const { calls, subs } = collect(flow);
  const approvals = def.approvals ?? [];
  const inputs = def.id.startsWith("SW-") ? { brandId: "uuid!", ...(def.inputs ?? {}) } : { brandId: "uuid", ...(def.inputs ?? {}) };
  return {
    id: def.id,
    name: def.name,
    kind: def.id.startsWith("SW-") ? "subworkflow" : "workflow",
    phase: def.phase,
    category: def.category,
    version: def.version ?? "1.0.0",
    description: def.description,
    trigger: def.trigger,
    inputs: objectSchema(inputs),
    outputs: objectSchema({ status: "enum:succeeded|failed|blocked|awaiting_approval|waiting", ...(def.outputs ?? {}) }),
    steps: flow.map(describe),
    api_calls: calls,
    subworkflows: subs,
    depends_on: def.depends ?? [],
    integrations: def.integrations,
    mcp_tools: def.mcp ?? [],
    requires_approval: approvals.length > 0,
    approval_actions: approvals,
    default_config: def.config ?? {},
    config_schema: configSchema(def.config ?? {}),
  };
}
