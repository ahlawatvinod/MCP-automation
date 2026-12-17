import type { Principal } from "../auth.ts";
import { actorOf } from "../auth.ts";
import { AI_EFFORTS, EFFORT_RANK, allowedModels, findModel, modelCostRank, type AiEffort } from "../ai/models.ts";
import { audit, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { policyDenied } from "../errors.ts";
import { requestApproval } from "./approvals.ts";

/**
 * Per-brand AI settings (table ai_settings; platform defaults from CLAUDE_MODEL, CLAUDE_EFFORT,
 * AI_MIN_CONFIDENCE and AI_DEFAULT_MONTHLY_BUDGET_USD while a brand has no row).
 *
 * Changes that can raise spend or let less certain answers reach customers (pricier model,
 * higher effort, higher budget, removing the daily cap, re-enabling AI, lowering the
 * confidence floor) are filed as an `ai.settings_update` approval; everything else (lowering,
 * disabling) applies at once. Every change bumps `version` and is audited with before/after.
 */
export interface AiSettings {
  enabled: boolean;
  model: string;
  effort: AiEffort | "xhigh" | "max";
  min_confidence: number;
  monthly_budget_usd: number;
  daily_budget_usd: number | null;
  version: number;
  updated_at: Date | null;
  source: "brand" | "default";
}

export type AiSettingsPatch = Partial<Pick<AiSettings, "enabled" | "model" | "effort" | "min_confidence" | "monthly_budget_usd" | "daily_budget_usd">>;
const FIELDS = ["enabled", "model", "effort", "min_confidence", "monthly_budget_usd", "daily_budget_usd"] as const;
type Field = (typeof FIELDS)[number];

/** Platform switch (platform_settings) that offers premium models such as Fable 5.2. */
export const PREMIUM_SETTING = "ai.allow_premium_models";

export function defaultAiSettings(deps: Pick<Deps, "config">): AiSettings {
  const c = deps.config;
  return {
    enabled: true,
    model: c.CLAUDE_MODEL,
    effort: c.CLAUDE_EFFORT,
    min_confidence: c.AI_MIN_CONFIDENCE,
    monthly_budget_usd: c.AI_DEFAULT_MONTHLY_BUDGET_USD,
    daily_budget_usd: null,
    version: 0,
    updated_at: null,
    source: "default",
  };
}

export async function getAiSettings(tx: Tx, deps: Pick<Deps, "config">, brandId: string): Promise<AiSettings> {
  return (await getAiSettingsForBrand(tx, brandId)) ?? defaultAiSettings(deps);
}

export async function premiumAllowed(tx: Tx): Promise<boolean> {
  return (await platformSetting<boolean>(tx, PREMIUM_SETTING, false)) === true;
}

/** True when moving `field` from `from` to `to` can increase spend or risk. */
export function raises(field: Field, from: unknown, to: unknown): boolean {
  switch (field) {
    case "enabled":
      return from === false && to === true;
    case "model":
      return modelCostRank(String(to)) > modelCostRank(String(from));
    case "effort":
      return (EFFORT_RANK[String(to)] ?? 99) > (EFFORT_RANK[String(from)] ?? 99);
    case "min_confidence":
      return Number(to) < Number(from);
    case "monthly_budget_usd":
      return Number(to) > Number(from);
    case "daily_budget_usd":
      if (to === null) return from !== null; // removing the daily cap
      return from !== null && Number(to) > Number(from);
  }
}

async function validate(tx: Tx, patch: AiSettingsPatch): Promise<void> {
  if (patch.model !== undefined) {
    const allowed = allowedModels(await premiumAllowed(tx));
    if (!allowed.some((m) => m.id === patch.model)) {
      throw policyDenied("ai_model_not_allowed", findModel(patch.model) ? `${patch.model} needs the platform owner to allow premium models` : `Unknown model ${patch.model}`);
    }
  }
  if (patch.effort !== undefined && !AI_EFFORTS.includes(patch.effort as AiEffort)) throw policyDenied("ai_effort_not_allowed", "Effort must be low, medium or high");
}

async function write(tx: Tx, brandId: string, current: AiSettings, changes: AiSettingsPatch, actor: { kind: "user" | "api_key" | "mcp" | "workflow" | "system"; id: string }, userId: string | null, approvalId?: string): Promise<AiSettings> {
  const next = { ...current, ...changes };
  await tx.query(
    `INSERT INTO ai_settings (brand_id, enabled, model, effort, min_confidence, monthly_budget_usd, daily_budget_usd, version, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,now())
     ON CONFLICT (brand_id) DO UPDATE SET enabled = EXCLUDED.enabled, model = EXCLUDED.model, effort = EXCLUDED.effort,
       min_confidence = EXCLUDED.min_confidence, monthly_budget_usd = EXCLUDED.monthly_budget_usd, daily_budget_usd = EXCLUDED.daily_budget_usd,
       version = ai_settings.version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [brandId, next.enabled, next.model, next.effort, next.min_confidence, next.monthly_budget_usd, next.daily_budget_usd, userId],
  );
  const from = Object.fromEntries(Object.keys(changes).map((k) => [k, current[k as Field]]));
  const saved = (await getAiSettingsForBrand(tx, brandId))!;
  await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "ai.settings_updated", targetType: "ai_settings", targetId: brandId, metadata: { version: saved.version, from, to: changes, ...(approvalId ? { approval_id: approvalId } : {}) } });
  return saved;
}

async function getAiSettingsForBrand(tx: Tx, brandId: string): Promise<AiSettings | null> {
  const r = await one<{ enabled: boolean; model: string; effort: AiSettings["effort"]; min_confidence: string; monthly_budget_usd: string; daily_budget_usd: string | null; version: number; updated_at: Date }>(
    tx,
    "SELECT enabled, model, effort, min_confidence, monthly_budget_usd, daily_budget_usd, version, updated_at FROM ai_settings WHERE brand_id = $1",
    [brandId],
  );
  if (!r) return null;
  return { enabled: r.enabled, model: r.model, effort: r.effort, min_confidence: Number(r.min_confidence), monthly_budget_usd: Number(r.monthly_budget_usd), daily_budget_usd: r.daily_budget_usd === null ? null : Number(r.daily_budget_usd), version: r.version, updated_at: r.updated_at, source: "brand" };
}

export interface UpdateResult {
  settings: AiSettings;
  applied: string[];
  pending: string[];
  approval_id: string | null;
}

/** Applies safe changes now and files one approval request for the rest. */
export async function updateAiSettings(tx: Tx, deps: Deps, brandId: string, patch: AiSettingsPatch, p: Principal, justification?: string): Promise<UpdateResult> {
  await validate(tx, patch);
  const current = await getAiSettings(tx, deps, brandId);
  const now: AiSettingsPatch = {};
  const later: AiSettingsPatch = {};
  for (const f of FIELDS) {
    if (patch[f] === undefined || patch[f] === current[f]) continue;
    (raises(f, current[f], patch[f]) ? later : now)[f] = patch[f] as never;
  }
  const actor = actorOf(p);
  const userId = p.kind === "user" ? p.id : null;
  let settings = current;
  if (Object.keys(now).length) settings = await write(tx, brandId, current, now, actor, userId);
  let approvalId: string | null = null;
  if (Object.keys(later).length) {
    const from = Object.fromEntries(Object.keys(later).map((k) => [k, current[k as Field]]));
    const a = await requestApproval(tx, deps, {
      brandId,
      action: "ai.settings_update",
      title: `Raise AI settings: ${Object.keys(later).join(", ")}`,
      payload: { brand_id: brandId, changes: later, from },
      requestedBy: p,
      justification,
      targetType: "ai_settings",
      targetId: brandId,
    });
    approvalId = a.id;
  }
  return { settings, applied: Object.keys(now), pending: Object.keys(later), approval_id: approvalId };
}

/** Executor for ai.settings_update: re-validates (the premium switch may have changed) and applies. */
export async function onAiSettingsApproved(tx: Tx, deps: Deps, approval: { id: string; brand_id: string | null }, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(payload.brand_id);
  if (brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const changes = payload.changes as AiSettingsPatch;
  await validate(tx, changes);
  const current = await getAiSettings(tx, deps, brandId);
  const saved = await write(tx, brandId, current, changes, { kind: "system", id: "approval" }, null, approval.id);
  return { applied: Object.keys(changes), version: saved.version };
}
