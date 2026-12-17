import { readFile } from "node:fs/promises";
import type { CatalogEntry } from "@mikxx/core";
import { z } from "zod";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, HttpError, notFound, policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";

/**
 * Workflow registry. The catalog (workflows/dist/catalog.json, generated from the specs)
 * is the source of truth for what exists; each brand keeps a versioned config per workflow.
 * Enabling a workflow for a brand needs an approved `workflow.enable` request unless a
 * superadmin does it; runs are refused for workflows that are not enabled.
 */

const Id = z.string().regex(/^(MX|SW)-\d{3}$/);
export const CatalogEntrySchema = z.object({
  id: Id,
  name: z.string().min(1),
  kind: z.enum(["workflow", "subworkflow"]),
  phase: z.number().int().min(1).max(17),
  category: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+/),
  description: z.string(),
  trigger: z.object({ type: z.enum(["webhook", "cron", "manual", "subworkflow", "event"]), detail: z.string() }),
  inputs: z.record(z.string(), z.unknown()),
  outputs: z.record(z.string(), z.unknown()),
  steps: z.array(z.string()),
  api_calls: z.array(z.object({ method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), path: z.string(), purpose: z.string() })),
  subworkflows: z.array(Id),
  depends_on: z.array(Id),
  integrations: z.array(z.string().regex(/^[a-z_]{2,40}$/)),
  mcp_tools: z.array(z.string()),
  requires_approval: z.boolean(),
  approval_actions: z.array(z.string()),
  default_config: z.record(z.string(), z.unknown()),
  config_schema: z.record(z.string(), z.unknown()),
  definition_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).loose();
export const CatalogSchema = z.array(CatalogEntrySchema);

export function catalogPath(): string {
  return process.env.MIKXX_WORKFLOW_CATALOG ?? new URL("../../../../workflows/dist/catalog.json", import.meta.url).pathname;
}

export async function loadCatalogFile(path = catalogPath()): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw policyDenied("catalog_unavailable", `Could not read the workflow catalog (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); run the generator first`);
  }
}

export interface SyncResult {
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
  missing_dependencies: { id: string; missing: string[] }[];
}

/** Upserts the catalog in platform context. A changed definition resets build_status to 'built'. */
export async function syncCatalog(tx: Tx, raw: unknown, actorId: string): Promise<SyncResult> {
  const r = CatalogSchema.safeParse(raw);
  if (!r.success) throw badRequest("Invalid catalog", r.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })));
  const entries = r.data as CatalogEntry[];
  const ids = new Set(entries.map((e) => e.id));
  if (ids.size !== entries.length) throw badRequest("Catalog has duplicate ids");
  const existing = new Set((await many<{ id: string }>(tx, "SELECT id FROM workflows")).map((x) => x.id));
  const missing_dependencies = entries
    .map((e) => ({ id: e.id, missing: [...e.depends_on, ...e.subworkflows].filter((d) => !ids.has(d) && !existing.has(d)) }))
    .filter((m) => m.missing.length);

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  for (const e of entries) {
    const row = await one<{ inserted: boolean; changed: boolean }>(
      tx,
      `WITH prev AS (SELECT definition_hash, version, spec FROM workflows WHERE id = $1)
       INSERT INTO workflows (id, name, kind, phase, category, version, definition_hash, depends_on, integrations, mcp_tools, requires_approval, build_status, spec, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'built',$12, now())
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind, phase = EXCLUDED.phase, category = EXCLUDED.category,
         version = EXCLUDED.version, definition_hash = EXCLUDED.definition_hash, depends_on = EXCLUDED.depends_on,
         integrations = EXCLUDED.integrations, mcp_tools = EXCLUDED.mcp_tools, requires_approval = EXCLUDED.requires_approval,
         spec = EXCLUDED.spec,
         build_status = CASE WHEN workflows.definition_hash = EXCLUDED.definition_hash THEN workflows.build_status ELSE 'built' END,
         updated_at = CASE WHEN workflows.definition_hash = EXCLUDED.definition_hash AND workflows.spec = EXCLUDED.spec THEN workflows.updated_at ELSE now() END
       RETURNING (SELECT count(*) = 0 FROM prev) AS inserted,
                 (SELECT coalesce(bool_or(p.definition_hash <> $7 OR p.spec <> $12::jsonb), true) FROM prev p) AS changed`,
      [e.id, e.name, e.kind, e.phase, e.category, e.version, e.definition_hash, e.depends_on, e.integrations, e.mcp_tools, e.requires_approval, e],
    );
    if (row!.inserted) inserted++;
    else if (row!.changed) updated++;
    else unchanged++;
  }
  await audit(tx, { brandId: null, actorKind: "user", actorId, action: "workflows.synced", metadata: { total: entries.length, inserted, updated, unchanged } });
  return { total: entries.length, inserted, updated, unchanged, missing_dependencies };
}

export interface WorkflowRow {
  id: string;
  name: string;
  kind: string;
  phase: number;
  category: string;
  version: string;
  definition_hash: string;
  depends_on: string[];
  integrations: string[];
  mcp_tools: string[];
  requires_approval: boolean;
  build_status: string;
  spec: CatalogEntry;
}

export async function getWorkflow(tx: Tx, id: string): Promise<WorkflowRow> {
  const w = await one<WorkflowRow>(tx, "SELECT * FROM workflows WHERE id = $1", [id]);
  if (!w) throw notFound("Workflow");
  return w;
}

/** Everything the workflow needs, transitively: depends_on plus executed subworkflows. */
export async function dependencyClosure(tx: Tx, id: string): Promise<{ id: string; name: string | null; via: string; present: boolean }[]> {
  const all = await many<{ id: string; name: string; depends_on: string[]; spec: CatalogEntry }>(tx, "SELECT id, name, depends_on, spec FROM workflows");
  const by = new Map(all.map((w) => [w.id, w]));
  const out = new Map<string, { id: string; name: string | null; via: string; present: boolean }>();
  const queue: [string, string][] = [];
  const push = (from: string) => {
    const w = by.get(from);
    if (!w) return;
    for (const d of w.depends_on ?? []) queue.push([d, `${from}.depends_on`]);
    for (const d of w.spec?.subworkflows ?? []) queue.push([d, `${from}.subworkflows`]);
  };
  push(id);
  while (queue.length) {
    const [d, via] = queue.shift()!;
    if (d === id || out.has(d)) continue;
    const w = by.get(d);
    out.set(d, { id: d, name: w?.name ?? null, via, present: Boolean(w) });
    push(d);
  }
  return [...out.values()];
}

// Per-brand config ---------------------------------------------------------------------------
/** Minimal JSON Schema check for brand config: object, required, additionalProperties, property types/enums/bounds. */
export function validateConfig(schema: Record<string, unknown>, config: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const k of (schema.required as string[] | undefined) ?? []) if (!(k in config)) errors.push(`${k} is required`);
  for (const [k, v] of Object.entries(config)) {
    const p = props[k];
    if (!p) {
      if (schema.additionalProperties === false) errors.push(`${k} is not a known setting`);
      continue;
    }
    const types = ([] as unknown[]).concat(p.type ?? []);
    const actual = v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
    if (types.length && !types.some((t) => t === actual || (t === "number" && actual === "integer"))) errors.push(`${k} must be ${types.join("|")}`);
    if (Array.isArray(p.enum) && !p.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) errors.push(`${k} must be one of ${JSON.stringify(p.enum)}`);
    if (typeof v === "number") {
      if (typeof p.minimum === "number" && v < p.minimum) errors.push(`${k} must be >= ${p.minimum}`);
      if (typeof p.maximum === "number" && v > p.maximum) errors.push(`${k} must be <= ${p.maximum}`);
    }
    if (typeof v === "string" && typeof p.maxLength === "number" && v.length > p.maxLength) errors.push(`${k} is too long`);
  }
  return errors;
}

export interface ConfigRow {
  workflow_id: string;
  enabled: boolean;
  config: Record<string, unknown>;
  config_version: number;
  updated_by: string | null;
  updated_at: Date | null;
}

export async function getConfig(tx: Tx, workflowId: string): Promise<ConfigRow & { is_default: boolean }> {
  const w = await getWorkflow(tx, workflowId);
  const row = await one<ConfigRow>(tx, "SELECT workflow_id, enabled, config, config_version, updated_by, updated_at FROM workflow_configs WHERE workflow_id = $1", [workflowId]);
  if (row) return { ...row, config: { ...(w.spec.default_config ?? {}), ...row.config }, is_default: false };
  return { workflow_id: workflowId, enabled: false, config: w.spec.default_config ?? {}, config_version: 0, updated_by: null, updated_at: null, is_default: true };
}

async function writeConfig(tx: Tx, brandId: string, workflowId: string, enabled: boolean, config: Record<string, unknown>, by: string): Promise<ConfigRow> {
  const row = await one<ConfigRow>(
    tx,
    `INSERT INTO workflow_configs (brand_id, workflow_id, enabled, config, config_version, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,1,$5, now())
     ON CONFLICT (brand_id, workflow_id) DO UPDATE SET enabled = EXCLUDED.enabled, config = EXCLUDED.config,
       config_version = workflow_configs.config_version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING workflow_id, enabled, config, config_version, updated_by, updated_at`,
    [brandId, workflowId, enabled, config, by],
  );
  await tx.query(
    "INSERT INTO workflow_config_history (brand_id, workflow_id, config_version, config, enabled, changed_by) VALUES ($1,$2,$3,$4,$5,$6)",
    [brandId, workflowId, row!.config_version, row!.config, row!.enabled, by],
  );
  return row!;
}

export async function updateConfig(
  tx: Tx,
  deps: Deps,
  brandId: string,
  workflowId: string,
  change: { config?: Record<string, unknown>; enabled?: boolean; justification?: string },
  who: { by: string; isSuperadmin: boolean; requestedBy: NewApproval["requestedBy"]; actorKind: "user" | "api_key" | "mcp" | "workflow" },
): Promise<{ config: ConfigRow; approval_required?: true; approval_id?: string }> {
  const w = await getWorkflow(tx, workflowId);
  await tx.query("SELECT 1 FROM workflow_configs WHERE workflow_id = $1 FOR UPDATE", [workflowId]);
  const current = await getConfig(tx, workflowId);
  const nextConfig = change.config ?? current.config;
  const errors = validateConfig(w.spec.config_schema ?? {}, nextConfig);
  if (errors.length) throw badRequest("Config does not match the workflow's config_schema", errors);

  const wantsEnable = change.enabled === true && !current.enabled;
  const directEnable = wantsEnable && who.isSuperadmin;
  const enabled = change.enabled === false ? false : directEnable ? true : current.enabled;

  let row: ConfigRow = current;
  const configChanged = JSON.stringify(nextConfig) !== JSON.stringify(current.config) || current.is_default;
  if (configChanged || enabled !== current.enabled) {
    row = await writeConfig(tx, brandId, workflowId, enabled, nextConfig, who.by);
    await audit(tx, {
      brandId, actorKind: who.actorKind, actorId: who.by.split(":")[1] ?? who.by, action: "workflow.config_updated", targetType: "workflow", targetId: workflowId,
      metadata: { config_version: row.config_version, enabled, superadmin_enable: directEnable },
    });
  }
  if (wantsEnable && !directEnable) {
    const a = await requestApproval(tx, deps, {
      brandId,
      action: "workflow.enable",
      title: `Enable ${w.id} ${w.name}`,
      payload: { brand_id: brandId, workflow_id: workflowId, config_version: row.config_version, definition_hash: w.definition_hash },
      requestedBy: who.requestedBy,
      justification: change.justification,
      targetType: "workflow",
      targetId: `${brandId}:${workflowId}`,
    });
    return { config: row, approval_required: true, approval_id: a.id };
  }
  return { config: row };
}

export async function onEnableApproved(tx: Tx, approval: { brand_id: string | null; id: string }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const w = await getWorkflow(tx, String(p.workflow_id));
  if (w.definition_hash !== p.definition_hash) throw new Error("Workflow definition changed since the request; ask again");
  const current = await getConfig(tx, w.id);
  if (current.config_version !== Number(p.config_version)) throw new Error("Config changed since the request; ask again");
  if (current.enabled) return { enabled: true, config_version: current.config_version };
  const row = await writeConfig(tx, brandId, w.id, true, current.config, `approval:${approval.id}`);
  await audit(tx, { brandId, actorKind: "system", action: "workflow.enabled", targetType: "workflow", targetId: w.id, metadata: { approval_id: approval.id, config_version: row.config_version } });
  return { enabled: true, config_version: row.config_version };
}

const js = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

// Runs ------------------------------------------------------------------------------------------
export async function startRun(
  tx: Tx,
  brandId: string,
  r: { workflow_id: string; status: string; trigger?: string; input?: unknown; output?: unknown; error?: unknown; approval_id?: string },
  actor: { kind: "user" | "api_key" | "mcp" | "workflow"; id: string },
): Promise<Record<string, unknown>> {
  await getWorkflow(tx, r.workflow_id);
  const cfg = await one<{ enabled: boolean }>(tx, "SELECT enabled FROM workflow_configs WHERE workflow_id = $1", [r.workflow_id]);
  if (!cfg?.enabled) {
    throw policyDenied("workflow_disabled", `${r.workflow_id} is not enabled for this brand`);
  }
  const terminal = ["succeeded", "failed", "blocked", "cancelled"].includes(r.status);
  const row = await one(
    tx,
    `INSERT INTO workflow_runs (brand_id, workflow_id, status, trigger, input, output, error, approval_id, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [brandId, r.workflow_id, r.status, r.trigger ?? null, js(r.input), js(r.output), js(r.error), r.approval_id ?? null, terminal ? new Date() : null],
  );
  await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "workflow.run_started", targetType: "workflow_run", targetId: String(row!.id), metadata: { workflow_id: r.workflow_id, status: r.status } });
  return row!;
}

/**
 * Manual start for the built-in engine: records a queued run and hands it to the worker.
 * The run row is committed before the job can be picked up only if the caller enqueues after
 * the transaction; routes call enqueueRun() once this returns.
 */
export async function createQueuedRun(
  tx: Tx,
  brandId: string,
  workflowId: string,
  input: Record<string, unknown>,
  actor: { kind: "user" | "api_key" | "mcp" | "workflow"; id: string },
): Promise<{ run_id: string }> {
  const w = await getWorkflow(tx, workflowId);
  const cfg = await one<{ enabled: boolean }>(tx, "SELECT enabled FROM workflow_configs WHERE workflow_id = $1", [workflowId]);
  if (!cfg?.enabled) {
    throw new HttpError(409, "workflow.disabled", `${workflowId} is not enabled for this brand`);
  }
  const row = await one<{ id: string }>(
    tx,
    `INSERT INTO workflow_runs (brand_id, workflow_id, status, trigger, input, definition_hash)
     VALUES ($1,$2,'queued','manual',$3,$4) RETURNING id`,
    [brandId, workflowId, JSON.stringify(input), w.definition_hash],
  );
  await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "workflow.run_queued", targetType: "workflow_run", targetId: row!.id, metadata: { workflow_id: workflowId } });
  return { run_id: row!.id };
}

/**
 * Runs a refusable run-start and, when it is refused because the workflow is disabled, records
 * the refusal in its own transaction (the refused one rolls back with its audit row).
 */
export async function withRefusalAudit<T>(deps: Deps, brandId: string, workflowId: string, actor: { kind: "user" | "api_key" | "mcp" | "workflow"; id: string }, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "policy.workflow_disabled" || code === "workflow.disabled") {
      await deps.db.brand(brandId, (tx) =>
        audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "workflow.run_refused", targetType: "workflow", targetId: workflowId, metadata: { reason: "disabled" } }),
      );
    }
    throw e;
  }
}
