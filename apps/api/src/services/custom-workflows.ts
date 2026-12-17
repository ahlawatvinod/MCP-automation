import { z } from "zod";
import { compileCustom, DefinitionSchema, definitionHashOf, describeCustom, integrationsOf, sensitiveSteps, type CustomDefinition } from "../../../../workflows/engine/custom.ts";
import type { Def } from "../../../../workflows/engine/index.ts";
import { actorOf, type Principal } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, conflict, HttpError, notFound, policyDenied } from "../errors.ts";
import { requestApproval } from "./approvals.ts";

/**
 * Custom workflows (CW-0001…): brand-owned, versioned automations created in the dashboard
 * or through MCP. PostgreSQL holds the authoritative state; the worker runs them through the
 * built-in engine (see workflows/engine/custom.ts for what a definition may contain).
 *
 * Lifecycle: draft → (request enable) → pending_approval → enabled ↔ disabled → archived.
 * Enabling approves one exact version; a superadmin signed in to the dashboard enables
 * directly (as for catalog workflows), every other caller (brand admins, MCP clients, API
 * keys) creates a `custom_workflow.enable` approval that someone else must decide.
 * Editing an enabled workflow adds a version that runs only once it is approved too.
 */

export const CwId = z.string().regex(/^CW-\d{4}$/);
export const NewCustom = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  category: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/).default("custom"),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  definition: z.unknown(),
  change_note: z.string().max(500).optional(),
});
export const CustomPatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  category: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/).optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
  definition: z.unknown().optional(),
  change_note: z.string().max(500).optional(),
});

export type Via = "dashboard" | "mcp" | "api";
export function viaOf(p: Principal): Via {
  if (p.kind === "user") return "dashboard";
  return p.clientKind === "mcp" || p.clientKind === "oauth" ? "mcp" : "api";
}
const who = (p: Principal) => {
  const a = actorOf(p);
  return `${a.kind}:${a.id}`;
};

export function parseDefinition(raw: unknown): CustomDefinition {
  const r = DefinitionSchema.safeParse(raw);
  if (!r.success) throw badRequest("Invalid workflow definition", r.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })));
  return r.data;
}

export interface CustomRow {
  brand_id: string;
  id: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  status: string;
  current_version: number;
  enabled_version: number | null;
  pending_approval_id: string | null;
  duplicated_from: string | null;
  created_by: string;
  created_via: Via;
  created_at: Date;
  updated_by: string;
  updated_at: Date;
}

/** Status shown to people: a pending request that was rejected or expired falls back. */
export const EFFECTIVE_STATUS = `CASE WHEN cw.status = 'pending_approval' AND coalesce(ar.status, 'pending') <> 'pending'
  THEN CASE WHEN cw.enabled_version IS NULL THEN 'draft' ELSE 'disabled' END ELSE cw.status END`;

export async function listCustom(tx: Tx): Promise<(CustomRow & { effective_status: string })[]> {
  return many(
    tx,
    `SELECT cw.*, ${EFFECTIVE_STATUS} AS effective_status FROM custom_workflows cw
       LEFT JOIN approval_requests ar ON ar.id = cw.pending_approval_id
      ORDER BY cw.id`,
  );
}

export async function getCustom(tx: Tx, id: string): Promise<CustomRow & { effective_status: string }> {
  const row = await one<CustomRow & { effective_status: string }>(
    tx,
    `SELECT cw.*, ${EFFECTIVE_STATUS} AS effective_status FROM custom_workflows cw
       LEFT JOIN approval_requests ar ON ar.id = cw.pending_approval_id WHERE cw.id = $1`,
    [id],
  );
  if (!row) throw notFound("Workflow");
  return row;
}

export interface VersionRow {
  version: number;
  definition: CustomDefinition;
  definition_hash: string;
  name: string;
  change_note: string | null;
  created_by: string;
  created_via: Via;
  created_at: Date;
}

export async function versions(tx: Tx, id: string): Promise<VersionRow[]> {
  return many(tx, "SELECT version, definition, definition_hash, name, change_note, created_by, created_via, created_at FROM custom_workflow_versions WHERE workflow_id = $1 ORDER BY version DESC", [id]);
}

async function version(tx: Tx, id: string, v: number): Promise<VersionRow> {
  const row = await one<VersionRow>(tx, "SELECT version, definition, definition_hash, name, change_note, created_by, created_via, created_at FROM custom_workflow_versions WHERE workflow_id = $1 AND version = $2", [id, v]);
  if (!row) throw notFound("Workflow version");
  return row;
}

/** Full view: the row, its current definition, the steps in words, and warnings. */
export async function customDetail(tx: Tx, id: string) {
  const row = await getCustom(tx, id);
  const all = await versions(tx, id);
  const current = all.find((v) => v.version === row.current_version)!;
  return {
    ...row,
    kind: "custom" as const,
    definition: current.definition,
    definition_hash: current.definition_hash,
    steps_text: describeCustom(id, row.name, current.definition),
    integrations: integrationsOf(current.definition),
    sensitive_steps: sensitiveSteps(current.definition),
    has_unapproved_changes: row.enabled_version !== null && row.enabled_version !== row.current_version,
    versions: all.map(({ definition: _d, ...v }) => v),
  };
}

async function nextId(tx: Tx, brandId: string): Promise<string> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('custom_workflows:' || $1))", [brandId]);
  const r = await one<{ n: number }>(tx, "SELECT coalesce(max(substring(id from 4)::int), 0) + 1 AS n FROM custom_workflows");
  if (r!.n > 9999) throw policyDenied("custom_workflow_limit", "This brand has reached 9,999 custom workflows");
  return `CW-${String(r!.n).padStart(4, "0")}`;
}

export async function createCustom(tx: Tx, brandId: string, body: z.infer<typeof NewCustom>, p: Principal, duplicatedFrom?: string) {
  const def = parseDefinition(body.definition);
  const id = await nextId(tx, brandId);
  const by = who(p);
  const via = viaOf(p);
  await tx.query(
    `INSERT INTO custom_workflows (brand_id, id, name, description, category, tags, status, current_version, duplicated_from, created_by, created_via, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,'draft',1,$7,$8,$9,$8)`,
    [brandId, id, body.name, body.description, body.category, body.tags, duplicatedFrom ?? null, by, via],
  );
  await tx.query(
    `INSERT INTO custom_workflow_versions (brand_id, workflow_id, version, definition, definition_hash, name, change_note, created_by, created_via)
     VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
    [brandId, id, def, definitionHashOf(def), body.name, body.change_note ?? (duplicatedFrom ? `Duplicated from ${duplicatedFrom}` : "Created"), by, via],
  );
  const a = actorOf(p);
  await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "custom_workflow.created", targetType: "workflow", targetId: id, metadata: { via, version: 1, duplicated_from: duplicatedFrom ?? null } });
  return customDetail(tx, id);
}

export async function updateCustom(tx: Tx, brandId: string, id: string, patch: z.infer<typeof CustomPatch>, p: Principal) {
  const row = await getCustom(tx, id);
  await tx.query("SELECT 1 FROM custom_workflows WHERE id = $1 FOR UPDATE", [id]);
  if (row.status === "archived") throw policyDenied("workflow_archived", `${id} is archived; duplicate it to make changes`);
  const current = await version(tx, id, row.current_version);
  const def = patch.definition === undefined ? current.definition : parseDefinition(patch.definition);
  const name = patch.name ?? row.name;
  const by = who(p);
  const via = viaOf(p);
  const newVersion = definitionHashOf(def) !== current.definition_hash || name !== current.name;
  const v = newVersion ? row.current_version + 1 : row.current_version;
  if (newVersion) {
    await tx.query(
      `INSERT INTO custom_workflow_versions (brand_id, workflow_id, version, definition, definition_hash, name, change_note, created_by, created_via)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [brandId, id, v, def, definitionHashOf(def), name, patch.change_note ?? null, by, via],
    );
  }
  await tx.query(
    `UPDATE custom_workflows SET name = $2, description = coalesce($3, description), category = coalesce($4, category), tags = coalesce($5, tags),
        current_version = $6, updated_by = $7, updated_at = now() WHERE id = $1`,
    [id, name, patch.description ?? null, patch.category ?? null, patch.tags ?? null, v, by],
  );
  const a = actorOf(p);
  await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "custom_workflow.updated", targetType: "workflow", targetId: id, metadata: { via, version: v, new_version: newVersion } });
  return customDetail(tx, id);
}

export async function duplicateCustom(tx: Tx, brandId: string, id: string, p: Principal, name?: string) {
  const row = await getCustom(tx, id);
  const current = await version(tx, id, row.current_version);
  return createCustom(
    tx,
    brandId,
    { name: (name ?? `${row.name} (copy)`).slice(0, 120), description: row.description, category: row.category, tags: row.tags, definition: current.definition },
    p,
    `${id} v${row.current_version}`,
  );
}

/** Request (or, for a superadmin in the dashboard, perform) enabling the current version. */
export async function requestEnable(tx: Tx, deps: Deps, brandId: string, id: string, p: Principal, justification?: string) {
  const row = await getCustom(tx, id);
  await tx.query("SELECT 1 FROM custom_workflows WHERE id = $1 FOR UPDATE", [id]);
  if (row.status === "archived") throw policyDenied("workflow_archived", `${id} is archived`);
  if (row.status === "enabled" && row.enabled_version === row.current_version) return { ...(await customDetail(tx, id)), approval_required: false };
  const v = await version(tx, id, row.current_version);
  const a = actorOf(p);
  if (p.kind === "user" && p.isSuperadmin) {
    await tx.query("UPDATE custom_workflows SET status = 'enabled', enabled_version = $2, pending_approval_id = NULL, updated_by = $3, updated_at = now() WHERE id = $1", [id, v.version, who(p)]);
    await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "custom_workflow.enabled", targetType: "workflow", targetId: id, metadata: { version: v.version, superadmin_enable: true } });
    return { ...(await customDetail(tx, id)), approval_required: false };
  }
  const approval = await requestApproval(tx, deps, {
    brandId,
    action: "custom_workflow.enable",
    title: `Enable ${id} ${row.name} (version ${v.version})`,
    payload: { brand_id: brandId, workflow_id: id, version: v.version, definition_hash: v.definition_hash, sensitive_steps: sensitiveSteps(v.definition) },
    requestedBy: p,
    justification,
    targetType: "workflow",
    targetId: `${brandId}:${id}`,
  });
  await tx.query(
    `UPDATE custom_workflows SET status = CASE WHEN status = 'enabled' THEN status ELSE 'pending_approval' END, pending_approval_id = $2, updated_at = now() WHERE id = $1`,
    [id, approval.id],
  );
  return { ...(await customDetail(tx, id)), approval_required: true, approval_id: approval.id };
}

export async function onCustomEnableApproved(tx: Tx, approval: { brand_id: string | null; id: string }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (String(p.brand_id) !== approval.brand_id) throw new Error("Approval brand does not match");
  const id = String(p.workflow_id);
  const v = await version(tx, id, Number(p.version));
  if (v.definition_hash !== p.definition_hash) throw new Error("Workflow version changed since the request; ask again");
  const row = await getCustom(tx, id);
  if (row.status === "archived") throw new Error("Workflow was archived");
  await tx.query("UPDATE custom_workflows SET status = 'enabled', enabled_version = $2, pending_approval_id = NULL, updated_by = $3, updated_at = now() WHERE id = $1", [id, v.version, `approval:${approval.id}`]);
  await audit(tx, { brandId: approval.brand_id, actorKind: "system", action: "custom_workflow.enabled", targetType: "workflow", targetId: id, metadata: { approval_id: approval.id, version: v.version } });
  return { enabled: true, workflow_id: id, version: v.version };
}

export async function setDisabled(tx: Tx, brandId: string, id: string, p: Principal, archive = false) {
  const row = await getCustom(tx, id);
  if (row.status === "archived") return customDetail(tx, id);
  await tx.query(
    "UPDATE custom_workflows SET status = $2, pending_approval_id = NULL, updated_by = $3, updated_at = now() WHERE id = $1",
    [id, archive ? "archived" : row.enabled_version === null ? "draft" : "disabled", who(p)],
  );
  if (row.pending_approval_id) await tx.query("UPDATE approval_requests SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [row.pending_approval_id]);
  const a = actorOf(p);
  await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: archive ? "custom_workflow.archived" : "custom_workflow.disabled", targetType: "workflow", targetId: id });
  return customDetail(tx, id);
}

/** Queue a run of the enabled version. Refused (409) when not enabled. */
export async function queueCustomRun(tx: Tx, brandId: string, id: string, input: Record<string, unknown>, trigger: string, startedBy: string, triggerEvent?: string): Promise<{ run_id: string; version: number }> {
  const row = await getCustom(tx, id);
  if (row.status !== "enabled" || row.enabled_version === null) throw new HttpError(409, "workflow.disabled", `${id} is not enabled for this brand`);
  const v = await version(tx, id, row.enabled_version);
  const run = await one<{ id: string }>(
    tx,
    `INSERT INTO workflow_runs (brand_id, workflow_id, workflow_version, status, trigger, trigger_event, input, definition_hash, started_by)
     VALUES ($1,$2,$3,'queued',$4,$5,$6,$7,$8) RETURNING id`,
    [brandId, id, v.version, trigger, triggerEvent ?? null, JSON.stringify(input), v.definition_hash, startedBy],
  );
  await audit(tx, { brandId, actorKind: "system", actorId: startedBy, action: "workflow.run_queued", targetType: "workflow_run", targetId: run!.id, metadata: { workflow_id: id, version: v.version, trigger } });
  return { run_id: run!.id, version: v.version };
}

/** Engine definition for a run: the version pinned on the run (or the enabled one). */
export async function loadCustomDef(tx: Tx, id: string, pinned: number | null): Promise<Def | null> {
  const row = await one<{ name: string; enabled_version: number | null }>(tx, "SELECT name, enabled_version FROM custom_workflows WHERE id = $1", [id]);
  const v = pinned ?? row?.enabled_version;
  if (!row || !v) return null;
  const ver = await one<VersionRow>(tx, "SELECT * FROM custom_workflow_versions WHERE workflow_id = $1 AND version = $2", [id, v]);
  if (!ver) return null;
  return compileCustom(id, ver.name, parseDefinition(ver.definition), v);
}

/** Enabled custom workflows with a cron or event trigger, all brands (platform context). */
export async function triggeredCustom(tx: Tx): Promise<{ brand_id: string; id: string; timezone: string; trigger: CustomDefinition["trigger"]; last_fired: Date | null }[]> {
  return many(
    tx,
    `SELECT cw.brand_id, cw.id, b.timezone, v.definition->'trigger' AS trigger, s.last_fired
       FROM custom_workflows cw
       JOIN brands b ON b.id = cw.brand_id AND b.status = 'active'
       JOIN custom_workflow_versions v ON v.brand_id = cw.brand_id AND v.workflow_id = cw.id AND v.version = cw.enabled_version
       LEFT JOIN workflow_schedules s ON s.brand_id = cw.brand_id AND s.workflow_id = cw.id
      WHERE cw.status = 'enabled' AND v.definition->'trigger'->>'type' IN ('cron','event')`,
  );
}

/** A running custom workflow asks a person to approve its next steps (approval step). */
export async function requestStepApproval(tx: Tx, deps: Deps, brandId: string, runId: string, p: Principal, step: number, title: string) {
  if (p.kind !== "api_key" || p.clientKind !== "engine" || p.workflow?.runId !== runId) throw new HttpError(403, "forbidden", "Only the workflow engine for this run may request a step approval");
  const run = await one<{ workflow_id: string; status: string }>(tx, "SELECT workflow_id, status FROM workflow_runs WHERE id = $1", [runId]);
  if (!run) throw notFound("Workflow run");
  const existing = await one<{ id: string; status: string }>(tx, "SELECT id, status FROM approval_requests WHERE action = 'workflow.step_approval' AND target_id = $1 ORDER BY created_at DESC LIMIT 1", [`${runId}:${step}`]);
  if (existing) return { approval_required: true as const, approval_id: existing.id };
  try {
    const a = await requestApproval(tx, deps, {
      brandId,
      action: "workflow.step_approval",
      title: `${run.workflow_id}: ${title}`,
      payload: { brand_id: brandId, run_id: runId, workflow_id: run.workflow_id, step },
      requestedBy: p,
      targetType: "workflow_run",
      targetId: `${runId}:${step}`,
    });
    return { approval_required: true as const, approval_id: a.id };
  } catch (e) {
    if (e instanceof HttpError && e.statusCode === 409) throw conflict("A step approval is already pending");
    throw e;
  }
}
