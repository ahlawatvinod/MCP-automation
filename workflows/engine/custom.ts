import { createHash } from "node:crypto";
import { z } from "zod";
import { API, type ApiKey } from "../catalog/api.ts";
import { type CallArgs, type Ctx, type Def, EVENT_NAMES, type FlowItem, type Leaf, describe } from "../catalog/dsl.ts";
import { StopWorkflow } from "../catalog/lib.ts";
import { parseCron } from "./schedule.ts";

/**
 * Custom workflows: brand-owned automations created in the dashboard or through MCP.
 *
 * Catalog workflows (MX/SW) are TypeScript and change only through a code release. Custom
 * workflows (CW-0001…) are JSON data, so they can be created and edited at runtime, and are
 * therefore deliberately limited to declarative steps: call an allowlisted Mikxx API endpoint,
 * run a catalog sub-workflow, wait, ask a person for approval, set a variable, or stop.
 * There is no code, no expression language and no direct network access: every call goes
 * through the same API routes, RBAC, consent, window, budget and approval checks as any other
 * client, under a brand-bound engine principal.
 *
 * Values may use templates: a string that is exactly "{{input.x}}" is replaced by the value
 * (any type); "{{…}}" inside longer text is replaced by its text form. Roots: input, vars,
 * last, results, config, trigger.
 */

/** API endpoints a custom workflow may not call (engine bookkeeping, workflow management, destructive). */
const DENIED: ApiKey[] = ["health", "ready", "runsCreate", "runPatch", "wfConfigPut", "approvalCancel", "kbDelete"];
export const CUSTOM_API_KEYS = (Object.keys(API) as ApiKey[]).filter((k) => !DENIED.includes(k));

const PATH = /^(input|vars|last|results|config|trigger)(\.[A-Za-z0-9_-]+)*$/;
const Name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/);
const Json: z.ZodType<unknown> = z.lazy(() => z.union([z.string().max(4000), z.number(), z.boolean(), z.null(), z.array(Json).max(200), z.record(z.string().max(80), Json)]));

export const ConditionSchema = z
  .object({
    path: z.string().regex(PATH, "path must start with input, vars, last, results, config or trigger"),
    op: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "exists", "not_exists", "in", "contains"]),
    value: Json.optional(),
  })
  .strict();
export type Condition = z.infer<typeof ConditionSchema>;

const label = z.string().max(120).optional();
const when = ConditionSchema.optional();
export const StepSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("call"),
      api: z.enum(CUSTOM_API_KEYS as [ApiKey, ...ApiKey[]]),
      label,
      when,
      params: z.object({ id: z.string().max(200) }).strict().optional(),
      query: z.record(z.string().max(60), z.union([z.string().max(500), z.number(), z.boolean()])).optional(),
      body: Json.optional(),
    })
    .strict(),
  z.object({ type: z.literal("sub"), workflow: z.string().regex(/^SW-\d{3}$/), label, when, args: z.record(z.string(), Json).optional() }).strict(),
  z.object({ type: z.literal("wait"), seconds: z.number().int().min(1).max(30 * 86400), label, when }).strict(),
  z.object({ type: z.literal("approval"), label: z.string().min(1).max(120) }).strict(),
  z.object({ type: z.literal("set"), var: Name, value: Json, label, when }).strict(),
  z.object({ type: z.literal("stop"), status: z.enum(["succeeded", "blocked"]), reason: z.string().min(1).max(200), label, when }).strict(),
]);
export type CustomStep = z.infer<typeof StepSchema>;

export const TriggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual") }).strict(),
  z
    .object({ type: z.literal("cron"), cron: z.string().max(100) })
    .strict()
    .refine((t) => {
      try {
        parseCron(t.cron);
        return true;
      } catch {
        return false;
      }
    }, "invalid cron expression (5 fields)"),
  z.object({ type: z.literal("event"), event: z.enum(EVENT_NAMES) }).strict(),
]);

export const DefinitionSchema = z
  .object({
    trigger: TriggerSchema,
    inputs: z.record(Name, z.string().regex(/^(uuid|string|number|integer|boolean|object|array|date-time)!?$/)).default({}),
    config: z.record(Name, Json).default({}),
    steps: z.array(StepSchema).min(1).max(50),
  })
  .strict();
export type CustomDefinition = z.infer<typeof DefinitionSchema>;

/** Integrations a definition touches, from the API paths it calls (for the dashboard and checks). */
export function integrationsOf(d: CustomDefinition): string[] {
  const out = new Set<string>(["internal"]);
  for (const s of d.steps) {
    if (s.type !== "call") continue;
    const p = API[s.api].path;
    if (/\/messages|\/conversations|\/templates|\/campaigns/.test(p)) out.add("whatsapp");
    if (/\/social/.test(p)) out.add("meta_graph");
    if (/\/ads/.test(p)) out.add("meta_marketing");
    if (/draft-reply/.test(p)) out.add("anthropic");
    if (s.api === "webhookDeliver") out.add("custom_webhook");
    if (s.api === "connectorSend" && s.params?.id && /^(smtp|hostinger_email|telegram|website_api|gmail|google_calendar|linkedin|razorpay|stripe|sms)$/.test(s.params.id)) out.add(s.params.id);
    if (s.api === "sheetAppend") out.add("google_sheets");
    if (s.api === "driveFile") out.add("google_drive");
    if (s.api === "analyticsReport") out.add("google_analytics");
  }
  return [...out];
}

/** Steps that can reach people or money only after a human approval (shown as warnings). */
export function sensitiveSteps(d: CustomDefinition): string[] {
  const sensitive: ApiKey[] = ["messageSend", "conversationReply", "campaignRequestLaunch", "socialRequestPublish", "adsRequestCreate", "adsRequestActivate", "adsRequestBudget", "templateSubmit", "connectorSend"];
  return d.steps.flatMap((s, i) => (s.type === "call" && sensitive.includes(s.api) ? [`step ${i + 1}: ${s.api}`] : []));
}

export function definitionHashOf(d: CustomDefinition): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as any)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(d))).digest("hex");
}

// Templates and conditions ---------------------------------------------------------------------
function lookup(ctx: Ctx, path: string): unknown {
  const [root, ...rest] = path.split(".");
  let cur: any = root === "trigger" ? ctx.vars.trigger : (ctx as any)[root!];
  for (const k of rest) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[k];
  }
  return cur;
}

const WHOLE = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/;
const PART = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
export function render(v: unknown, ctx: Ctx): unknown {
  if (typeof v === "string") {
    const m = v.match(WHOLE);
    if (m && PATH.test(m[1]!)) return lookup(ctx, m[1]!);
    return v.replace(PART, (all, p: string) => {
      if (!PATH.test(p)) return all;
      const x = lookup(ctx, p);
      return x === undefined || x === null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x);
    });
  }
  if (Array.isArray(v)) return v.map((x) => render(x, ctx));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x, ctx)]));
  return v;
}

export function evaluate(c: Condition, ctx: Ctx): boolean {
  const a = lookup(ctx, c.path);
  const b = render(c.value, ctx);
  switch (c.op) {
    case "exists":
      return a !== undefined && a !== null;
    case "not_exists":
      return a === undefined || a === null;
    case "eq":
      return JSON.stringify(a) === JSON.stringify(b);
    case "ne":
      return JSON.stringify(a) !== JSON.stringify(b);
    case "gt":
      return Number(a) > Number(b);
    case "gte":
      return Number(a) >= Number(b);
    case "lt":
      return Number(a) < Number(b);
    case "lte":
      return Number(a) <= Number(b);
    case "in":
      return Array.isArray(b) && b.some((x) => JSON.stringify(x) === JSON.stringify(a));
    case "contains":
      return Array.isArray(a) ? a.some((x) => JSON.stringify(x) === JSON.stringify(b)) : String(a ?? "").includes(String(b ?? ""));
  }
}

const condText = (c: Condition) => `${c.path} ${c.op}${c.value === undefined ? "" : ` ${JSON.stringify(c.value)}`}`;

// Compiler --------------------------------------------------------------------------------------
function leafOf(s: Exclude<CustomStep, { type: "approval" }>, i: number): Leaf {
  const name = s.label ?? `Step ${i + 1}`;
  switch (s.type) {
    case "call":
      return {
        t: "call",
        api: s.api,
        purpose: name,
        args: (ctx) => {
          const a: CallArgs = {};
          if (s.params) a.params = { id: String(render(s.params.id, ctx) ?? "") || null };
          if (s.query) a.query = render(s.query, ctx) as CallArgs["query"];
          if (s.body !== undefined) a.body = render(s.body, ctx);
          return a;
        },
      };
    case "sub":
      return { t: "sub", id: s.workflow, purpose: name, args: (ctx) => (render(s.args ?? {}, ctx) as Record<string, unknown>) };
    case "wait":
      return { t: "wait", seconds: s.seconds, purpose: name };
    case "set":
      return {
        t: "code",
        text: `Set ${s.var} — ${name}`,
        fn: (ctx) => {
          ctx.vars[s.var] = render(s.value, ctx);
          return ctx.last;
        },
      };
    case "stop":
      return {
        t: "code",
        text: `Stop as ${s.status}: ${s.reason}`,
        fn: () => {
          throw new StopWorkflow(s.status, s.reason);
        },
      };
  }
}

/**
 * The engine definition of one custom workflow version. The brand-context sub-workflow runs
 * first (a paused or archived brand stops the run); the host records start and finish.
 */
export function compileCustom(id: string, name: string, d: CustomDefinition, version: number): Def {
  const flow: FlowItem[] = [{ t: "sub", id: "SW-001", purpose: "Resolve brand context and integration states", role: "context", args: () => ({}) }];
  d.steps.forEach((s, i) => {
    if (s.type === "approval") {
      flow.push({ t: "call", api: "approvalRequest", purpose: `Request approval — ${s.label}`, args: (ctx) => ({ params: { id: ctx.runId ?? null }, body: { step: i + 1, title: s.label } }) });
      flow.push({ t: "gate", purpose: s.label });
      return;
    }
    const leaf = leafOf(s, i);
    flow.push(s.when ? { t: "branch", condition: condText(s.when), when: (ctx) => evaluate(s.when!, ctx), then: leaf } : leaf);
  });
  const trigger =
    d.trigger.type === "cron"
      ? { type: "cron" as const, detail: d.trigger.cron }
      : d.trigger.type === "event"
        ? { type: "event" as const, detail: d.trigger.event }
        : { type: "manual" as const, detail: "Run from the dashboard, the run endpoint or an MCP client" };
  return {
    id,
    name,
    phase: 1,
    category: "custom",
    description: name,
    trigger,
    flow,
    inputs: d.inputs,
    integrations: integrationsOf(d) as Def["integrations"],
    config: d.config,
    version: String(version),
  };
}

/** Human-readable step list (for the diagram and version diffs). */
export function describeCustom(id: string, name: string, d: CustomDefinition): string[] {
  return compileCustom(id, name, d, 1).flow.map(describe);
}
