import { audit, many, one, type Tx } from "../db.ts";
import { estimateCostMicroUsd, microToUsd, usdToMicro } from "../ai/models.ts";
import type { SupportUsage } from "../deps.ts";
import type { AiSettings } from "./ai-settings.ts";

/**
 * AI usage ledger (ai_usage), budgets and the per-brand circuit breaker. All functions run in
 * the brand's RLS context except the admin summary (platform). Rows carry the injected clock
 * (deps.now) so budgets and the breaker are deterministic in tests.
 */
export type UsageOutcome = "ok" | "refusal" | "max_tokens" | "error" | "budget_blocked" | "disabled" | "breaker_open" | "no_key";
export type KeySource = "brand" | "platform" | "env" | "none";

export interface UsageRow {
  brandId: string;
  conversationId?: string | null;
  messageId?: string | null;
  purpose: string;
  keySource: KeySource;
  keyFingerprint?: string | null;
  modelRequested: string;
  usage?: SupportUsage | null;
  latencyMs?: number | null;
  outcome: UsageOutcome;
  errorCode?: string | null;
  retrievedDocIds?: string[];
  citedDocIds?: string[];
  at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function recordUsage(tx: Tx, r: UsageRow): Promise<{ id: number; cost_micro_usd: number }> {
  const u = r.usage;
  const tokens = {
    input_tokens: u?.input_tokens ?? 0,
    output_tokens: u?.output_tokens ?? 0,
    cache_read_tokens: u?.cache_read_tokens ?? 0,
    cache_write_tokens: u?.cache_write_tokens ?? 0,
  };
  const cost = u ? estimateCostMicroUsd(u.model_served, u.model_requested, tokens).micro_usd : 0;
  const row = await one<{ id: number }>(
    tx,
    `INSERT INTO ai_usage (brand_id, conversation_id, message_id, purpose, key_source, key_fingerprint, model_requested, model_served,
        request_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micro_usd, latency_ms, outcome,
        error_code, fallback_used, retrieved_doc_ids, cited_doc_ids, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
    [
      r.brandId, r.conversationId ?? null, r.messageId ?? null, r.purpose, r.keySource, r.keyFingerprint ?? null,
      u?.model_requested ?? r.modelRequested, u?.model_served ?? null, u?.request_id ?? null,
      tokens.input_tokens, tokens.output_tokens, tokens.cache_read_tokens, tokens.cache_write_tokens, cost,
      r.latencyMs ?? null, r.outcome, r.errorCode ?? null, u?.fallback_used ?? false,
      (r.retrievedDocIds ?? []).filter((id) => UUID.test(id)), (r.citedDocIds ?? []).filter((id) => UUID.test(id)), r.at,
    ],
  );
  return { id: row!.id, cost_micro_usd: cost };
}

// Budgets -----------------------------------------------------------------------------------
export const BUDGET_WARNING_RATIO = 0.8;

export interface BudgetStatus {
  state: "ok" | "warning" | "exceeded" | "zero";
  blocked_by: "monthly" | "daily" | "zero" | null;
  month_spent_usd: number;
  month_cap_usd: number;
  month_used_ratio: number | null;
  day_spent_usd: number;
  day_cap_usd: number | null;
  period_start: string;
  estimate: true;
}

function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
function dayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function spentMicro(tx: Tx, since: Date, until: Date): Promise<number> {
  const r = await one<{ s: number | string }>(tx, "SELECT coalesce(sum(cost_micro_usd), 0) AS s FROM ai_usage WHERE created_at >= $1 AND created_at <= $2", [since, until]);
  return Number(r?.s ?? 0);
}

export async function budgetStatus(tx: Tx, s: Pick<AiSettings, "monthly_budget_usd" | "daily_budget_usd">, now: Date): Promise<BudgetStatus & { month_spent_micro: number }> {
  const month = await spentMicro(tx, monthStart(now), now);
  const day = await spentMicro(tx, dayStart(now), now);
  const capM = usdToMicro(s.monthly_budget_usd);
  const capD = s.daily_budget_usd === null ? null : usdToMicro(s.daily_budget_usd);
  let blocked: BudgetStatus["blocked_by"] = null;
  if (capM === 0 || capD === 0) blocked = "zero";
  else if (month >= capM) blocked = "monthly";
  else if (capD !== null && day >= capD) blocked = "daily";
  const ratio = capM > 0 ? month / capM : null;
  const state: BudgetStatus["state"] = blocked === "zero" ? "zero" : blocked ? "exceeded" : ratio !== null && ratio >= BUDGET_WARNING_RATIO ? "warning" : "ok";
  return {
    state,
    blocked_by: blocked,
    month_spent_usd: microToUsd(month),
    month_cap_usd: s.monthly_budget_usd,
    month_used_ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
    day_spent_usd: microToUsd(day),
    day_cap_usd: s.daily_budget_usd,
    period_start: monthStart(now).toISOString(),
    estimate: true,
    month_spent_micro: month,
  };
}

/** Audits the first time this month's estimated spend crosses 80% of the monthly cap. */
export async function auditBudgetCrossing(tx: Tx, brandId: string, s: Pick<AiSettings, "monthly_budget_usd">, before: number, added: number): Promise<void> {
  const cap = usdToMicro(s.monthly_budget_usd);
  if (cap <= 0 || added <= 0) return;
  const threshold = cap * BUDGET_WARNING_RATIO;
  if (before < threshold && before + added >= threshold) {
    await audit(tx, { brandId, actorKind: "system", action: "ai.budget_warning", targetType: "ai_settings", targetId: brandId, metadata: { month_spent_usd: microToUsd(before + added), month_cap_usd: s.monthly_budget_usd, ratio: BUDGET_WARNING_RATIO, estimate: true } });
  }
  if (before < cap && before + added >= cap) {
    await audit(tx, { brandId, actorKind: "system", action: "ai.budget_reached", targetType: "ai_settings", targetId: brandId, metadata: { month_spent_usd: microToUsd(before + added), month_cap_usd: s.monthly_budget_usd, estimate: true } });
  }
}

/** True when no budget_blocked row exists yet for this brand today (audit once per day). */
export async function firstBudgetBlockToday(tx: Tx, now: Date): Promise<boolean> {
  const r = await one(tx, "SELECT 1 FROM ai_usage WHERE outcome = 'budget_blocked' AND created_at >= $1 AND created_at <= $2 LIMIT 1", [dayStart(now), now]);
  return !r;
}

// Circuit breaker ---------------------------------------------------------------------------
export const BREAKER = { failures: 5, windowMs: 10 * 60_000, cooldownMs: 5 * 60_000 };

export interface BreakerState {
  state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  open_until: string | null;
  last_error_code: string | null;
}

/**
 * Derived from the ledger, so the API and the worker agree without shared memory: N
 * consecutive failed calls within the window trip the breaker; it stays open for the
 * cooldown after the latest failure. Calls skipped while open are not counted, so the next
 * recorded failure after a trip is the half-open trial, which re-opens it.
 */
export async function breakerState(tx: Tx, now: Date): Promise<BreakerState> {
  const rows = await many<{ outcome: string; error_code: string | null; created_at: Date }>(
    tx,
    `SELECT outcome, error_code, created_at FROM ai_usage WHERE outcome IN ('ok','refusal','max_tokens','error') AND created_at <= $1
      ORDER BY created_at DESC, id DESC LIMIT 50`,
    [now],
  );
  const run: Date[] = [];
  for (const r of rows) {
    if (r.outcome !== "error") break;
    run.push(new Date(r.created_at));
  }
  const last = rows[0]?.outcome === "error" ? rows[0].error_code : null;
  let tripped = false;
  for (let i = 0; i + BREAKER.failures - 1 < run.length; i++) {
    if (run[i]!.getTime() - run[i + BREAKER.failures - 1]!.getTime() <= BREAKER.windowMs) {
      tripped = true;
      break;
    }
  }
  if (!tripped) return { state: "closed", consecutive_failures: run.length, open_until: null, last_error_code: last };
  const until = new Date(run[0]!.getTime() + BREAKER.cooldownMs);
  return { state: now < until ? "open" : "half_open", consecutive_failures: run.length, open_until: until.toISOString(), last_error_code: last };
}

// Reports -----------------------------------------------------------------------------------
export interface UsageQuery {
  from: Date;
  to: Date;
  group: "day" | "model";
}

const TOTALS = `count(*) FILTER (WHERE outcome IN ('ok','refusal','max_tokens','error'))::int AS calls,
  count(*) FILTER (WHERE outcome = 'ok')::int AS ok,
  count(*) FILTER (WHERE outcome = 'error')::int AS errors,
  count(*) FILTER (WHERE outcome IN ('refusal','max_tokens'))::int AS handed_over,
  count(*) FILTER (WHERE outcome IN ('budget_blocked','disabled','breaker_open','no_key'))::int AS skipped,
  coalesce(sum(input_tokens), 0)::bigint AS input_tokens, coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
  coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens, coalesce(sum(cache_write_tokens), 0)::bigint AS cache_write_tokens,
  coalesce(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd`;

type TotalsRow = { calls: number; ok: number; errors: number; handed_over: number; skipped: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_micro_usd: number | string };

function withUsd<T extends TotalsRow>(r: T): Omit<T, "cost_micro_usd"> & { cost_usd: number } {
  const { cost_micro_usd, ...rest } = r;
  return { ...rest, input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), cache_read_tokens: Number(r.cache_read_tokens), cache_write_tokens: Number(r.cache_write_tokens), cost_usd: microToUsd(Number(cost_micro_usd)) };
}

/** Totals and a series for the brand in the current RLS context (or all brands in platform context). */
export async function usageReport(tx: Tx, q: UsageQuery) {
  const totals = await one<TotalsRow>(tx, `SELECT ${TOTALS} FROM ai_usage WHERE created_at >= $1 AND created_at < $2`, [q.from, q.to]);
  const key = q.group === "day" ? "to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')" : "coalesce(model_served, model_requested)";
  const series = await many<TotalsRow & { key: string }>(
    tx,
    `SELECT ${key} AS key, ${TOTALS} FROM ai_usage WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY 1`,
    [q.from, q.to],
  );
  return { from: q.from.toISOString(), to: q.to.toISOString(), group: q.group, estimate: true, totals: withUsd(totals!), series: series.map(withUsd) };
}

/** Platform context only: per-brand totals for the superadmin overview. */
export async function usageByBrand(tx: Tx, from: Date, to: Date) {
  const rows = await many<TotalsRow & { brand_id: string; brand_name: string }>(
    tx,
    `SELECT t.*, b.name AS brand_name FROM (
        SELECT brand_id, ${TOTALS} FROM ai_usage WHERE created_at >= $1 AND created_at < $2 GROUP BY brand_id
      ) t JOIN brands b ON b.id = t.brand_id ORDER BY b.name`,
    [from, to],
  );
  return rows.map(withUsd);
}
