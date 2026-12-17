import { evaluateBudget, type BudgetCaps, type BudgetVerdict } from "@mikxx/core";
import { audit, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { conflict, HttpError, notFound, policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";
import { syncWithApproval } from "./campaigns.ts";
import { channelCredentials, getIntegration, type ChannelRow } from "./credentials.ts";

/**
 * Ad automation with three hard rules:
 *  1. Campaigns are created on Meta PAUSED, after one approval.
 *  2. A campaign is set ACTIVE only by the executor of an approved `ads.activate` request
 *     (two approvers), and only when the brand's meta_marketing integration is live and
 *     platform live mode is on (or the ad account is a Meta sandbox account in sandbox mode).
 *  3. Every budget goes through the brand's caps (evaluateBudget); pausing is always allowed.
 */

export interface AdCampaignRow {
  id: string;
  brand_id: string;
  ad_account_id: string;
  name: string;
  objective: string;
  daily_budget_minor: number;
  currency: string;
  targeting: Record<string, unknown>;
  creative: Record<string, unknown>;
  status: string;
  external_campaign_id: string | null;
  approval_id: string | null;
  created_by: string;
}

export async function getCaps(tx: Tx): Promise<BudgetCaps & { currency: string }> {
  const row = await one<{ currency: string; daily_cap_minor: number; monthly_cap_minor: number; per_change_max_pct: number }>(tx, "SELECT * FROM ad_budgets LIMIT 1");
  return {
    currency: row?.currency ?? "INR",
    dailyCapMinor: Number(row?.daily_cap_minor ?? 0),
    monthlyCapMinor: Number(row?.monthly_cap_minor ?? 0),
    perChangeMaxPct: row?.per_change_max_pct ?? 20,
  };
}

function monthBounds(now: Date): { start: string; daysLeft: number } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return { start: new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10), daysLeft: daysInMonth - now.getUTCDate() + 1 };
}

export async function spendSnapshot(tx: Tx, now: Date, excludeCampaignId?: string): Promise<{ otherActiveDailyMinor: number; monthSpentMinor: number; daysLeftInMonth: number }> {
  const { start, daysLeft } = monthBounds(now);
  const active = await one<{ s: number }>(
    tx,
    "SELECT coalesce(sum(daily_budget_minor),0)::bigint AS s FROM ad_campaigns WHERE status = 'active' AND ($1::uuid IS NULL OR id <> $1)",
    [excludeCampaignId ?? null],
  );
  const spent = await one<{ s: number }>(tx, "SELECT coalesce(sum(spend_minor),0)::bigint AS s FROM ad_spend_daily WHERE day >= $1::date", [start]);
  return { otherActiveDailyMinor: Number(active?.s ?? 0), monthSpentMinor: Number(spent?.s ?? 0), daysLeftInMonth: daysLeft };
}

export async function checkBudget(tx: Tx, now: Date, c: { id?: string; currentDailyMinor: number; requestedDailyMinor: number }): Promise<BudgetVerdict> {
  const caps = await getCaps(tx);
  const snap = await spendSnapshot(tx, now, c.id);
  return evaluateBudget(caps, { currentDailyMinor: c.currentDailyMinor, requestedDailyMinor: c.requestedDailyMinor, ...snap });
}

async function loadCampaign(tx: Tx, id: string, lock = true): Promise<AdCampaignRow> {
  const c = await one<AdCampaignRow>(tx, `SELECT * FROM ad_campaigns WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  if (!c) throw notFound("Ad campaign");
  c.daily_budget_minor = Number(c.daily_budget_minor);
  return c;
}

async function adCreds(tx: Tx, deps: Deps, brandId: string, c: AdCampaignRow): Promise<{ channel: ChannelRow; creds: { accessToken: string } }> {
  const channel = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [c.ad_account_id]);
  if (!channel) throw policyDenied("channel_missing", "Ad account channel not found");
  return { channel, creds: await channelCredentials(tx, deps, brandId, channel, "meta_marketing") };
}

// Budget caps --------------------------------------------------------------------------------
export async function requestSetCaps(
  tx: Tx,
  deps: Deps,
  brandId: string,
  caps: { daily_cap_minor: number; monthly_cap_minor: number; per_change_max_pct: number; currency: string },
  requestedBy: NewApproval["requestedBy"],
  justification?: string,
): Promise<{ approval_id: string }> {
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "budget.set_caps",
    title: `Set ad caps: daily ${caps.daily_cap_minor}, monthly ${caps.monthly_cap_minor} (${caps.currency} minor units)`,
    payload: { brand_id: brandId, ...caps },
    requestedBy,
    justification,
    targetType: "ad_budget",
    targetId: brandId,
  });
  return { approval_id: a.id };
}

export async function onSetCapsApproved(tx: Tx, approvalBrandId: string | null, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (p.brand_id !== approvalBrandId) throw new Error("Approval brand does not match");
  await tx.query(
    `INSERT INTO ad_budgets (brand_id, currency, daily_cap_minor, monthly_cap_minor, per_change_max_pct, updated_at)
     VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (brand_id) DO UPDATE SET currency = EXCLUDED.currency, daily_cap_minor = EXCLUDED.daily_cap_minor,
       monthly_cap_minor = EXCLUDED.monthly_cap_minor, per_change_max_pct = EXCLUDED.per_change_max_pct, updated_at = now()`,
    [p.brand_id, p.currency, p.daily_cap_minor, p.monthly_cap_minor, p.per_change_max_pct],
  );
  await audit(tx, { brandId: String(p.brand_id), actorKind: "system", action: "ads.caps_set", targetType: "ad_budget", targetId: String(p.brand_id), metadata: { daily: p.daily_cap_minor, monthly: p.monthly_cap_minor } });
  return { caps_set: true };
}

// Create (PAUSED) ------------------------------------------------------------------------------
export async function requestCreate(tx: Tx, deps: Deps, brandId: string, id: string, requestedBy: NewApproval["requestedBy"]): Promise<{ approval_id: string; budget: BudgetVerdict }> {
  const c = await loadCampaign(tx, id);
  const status = await syncWithApproval(tx, "ad_campaigns", c, deps.now());
  if (!["draft", "rejected", "failed"].includes(status)) throw conflict(`Ad campaign is ${status}; only drafts can be submitted`);
  const integration = await getIntegration(tx, "meta_marketing");
  if (integration.activation_state === "disabled") throw policyDenied("integration_disabled", "The Meta Marketing integration is disabled for this brand");
  const verdict = await checkBudget(tx, deps.now(), { currentDailyMinor: 0, requestedDailyMinor: c.daily_budget_minor });
  if (verdict.outcome === "blocked") throw policyDenied("budget_blocked", verdict.reasons.join("; "), verdict);
  if (verdict.outcome === "over_cap") throw policyDenied("budget_over_cap", `Lower the budget to fit the brand caps first: ${verdict.reasons.join("; ")}`, verdict);
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "ads.create_campaign",
    title: `Create ad campaign "${c.name}" (PAUSED), ${c.daily_budget_minor} ${c.currency} minor/day`,
    payload: {
      brand_id: brandId,
      ad_campaign_id: c.id,
      ad_account_id: c.ad_account_id,
      name: c.name,
      objective: c.objective,
      daily_budget_minor: c.daily_budget_minor,
      targeting: c.targeting,
      creative: c.creative,
    },
    requestedBy,
    targetType: "ad_campaign",
    targetId: c.id,
  });
  await tx.query("UPDATE ad_campaigns SET status = 'pending_approval', approval_id = $2 WHERE id = $1", [c.id, a.id]);
  return { approval_id: a.id, budget: verdict };
}

export async function onCreateApproved(tx: Tx, deps: Deps, approvalBrandId: string | null, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (brandId !== approvalBrandId) throw new Error("Approval brand does not match");
  const c = await loadCampaign(tx, String(p.ad_campaign_id));
  if (c.status !== "pending_approval") throw new Error(`Ad campaign is ${c.status}`);
  if (c.name !== p.name || c.daily_budget_minor !== Number(p.daily_budget_minor) || c.ad_account_id !== p.ad_account_id || c.objective !== p.objective) {
    throw new Error("Ad campaign changed after approval was requested");
  }
  const integration = await getIntegration(tx, "meta_marketing");
  if (integration.activation_state === "disabled") throw new Error("Meta Marketing integration is disabled");
  const { channel, creds } = await adCreds(tx, deps, brandId, c);
  const res = await deps.meta.createPausedAdCampaign(creds, channel.external_id, { name: c.name, objective: c.objective, dailyBudgetMinor: c.daily_budget_minor });
  await tx.query("UPDATE ad_campaigns SET status = 'created_paused', external_campaign_id = $2 WHERE id = $1", [c.id, res.id]);
  await audit(tx, { brandId, actorKind: "system", action: "ads.campaign_created_paused", targetType: "ad_campaign", targetId: c.id, metadata: { external_campaign_id: res.id } });
  return { external_campaign_id: res.id, status: "created_paused" };
}

// Activate -----------------------------------------------------------------------------------
/** Where real spend may start. Returns null when allowed, else the reason. */
async function activationBlocker(tx: Tx, channel: ChannelRow): Promise<string | null> {
  const integration = await getIntegration(tx, "meta_marketing");
  if (integration.activation_state === "live") {
    if ((await platformSetting(tx, "live_mode", false)) !== true) return "Platform live mode is off";
    if (integration.status !== "live_verified" && integration.status !== "sandbox_verified") return `meta_marketing integration status is ${integration.status}`;
    return null;
  }
  if (integration.activation_state === "sandbox") {
    // Meta sandbox ad accounts cannot deliver or spend; only those may be activated in sandbox.
    return channel.metadata?.sandbox_account === true ? null : "Integration is in sandbox and this ad account is not a Meta sandbox account";
  }
  return "Meta Marketing integration is disabled";
}

export async function requestActivate(tx: Tx, deps: Deps, brandId: string, id: string, requestedBy: NewApproval["requestedBy"]): Promise<{ approval_id: string }> {
  const c = await loadCampaign(tx, id);
  if (c.status !== "created_paused" && c.status !== "paused") throw conflict(`Ad campaign is ${c.status}; only paused campaigns created on Meta can be activated`);
  if (!c.external_campaign_id) throw conflict("Ad campaign has not been created on Meta");
  const verdict = await checkBudget(tx, deps.now(), { id: c.id, currentDailyMinor: c.daily_budget_minor, requestedDailyMinor: c.daily_budget_minor });
  if (verdict.outcome !== "within_caps") throw policyDenied(verdict.outcome === "blocked" ? "budget_blocked" : "budget_over_cap", verdict.reasons.join("; "), verdict);
  const channel = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [c.ad_account_id]);
  if (!channel) throw policyDenied("channel_missing", "Ad account channel not found");
  const blocker = await activationBlocker(tx, channel);
  if (blocker) throw policyDenied("ads_not_live", blocker);
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "ads.activate",
    title: `Activate ad campaign "${c.name}" at ${c.daily_budget_minor} ${c.currency} minor/day`,
    payload: { brand_id: brandId, ad_campaign_id: c.id, external_campaign_id: c.external_campaign_id, daily_budget_minor: c.daily_budget_minor },
    requestedBy,
    targetType: "ad_campaign",
    targetId: c.id,
  });
  await audit(tx, { brandId, actorKind: "system", action: "ads.activate_requested", targetType: "ad_campaign", targetId: c.id, metadata: { approval_id: a.id } });
  return { approval_id: a.id };
}

export async function onActivateApproved(tx: Tx, deps: Deps, approvalBrandId: string | null, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (brandId !== approvalBrandId) throw new Error("Approval brand does not match");
  const c = await loadCampaign(tx, String(p.ad_campaign_id));
  if (c.status !== "created_paused" && c.status !== "paused") throw new Error(`Ad campaign is ${c.status}`);
  if (c.external_campaign_id !== p.external_campaign_id || c.daily_budget_minor !== Number(p.daily_budget_minor)) throw new Error("Ad campaign changed after approval was requested");
  const verdict = await checkBudget(tx, deps.now(), { id: c.id, currentDailyMinor: c.daily_budget_minor, requestedDailyMinor: c.daily_budget_minor });
  if (verdict.outcome !== "within_caps") throw new Error(`Budget no longer within caps: ${"reasons" in verdict ? verdict.reasons.join("; ") : ""}`);
  const { channel, creds } = await adCreds(tx, deps, brandId, c);
  const blocker = await activationBlocker(tx, channel);
  if (blocker) throw new Error(blocker);
  await deps.meta.updateAdCampaign(creds, c.external_campaign_id!, { status: "ACTIVE" });
  await tx.query("UPDATE ad_campaigns SET status = 'active' WHERE id = $1", [c.id]);
  await audit(tx, { brandId, actorKind: "system", action: "ads.campaign_activated", targetType: "ad_campaign", targetId: c.id });
  return { status: "active" };
}

// Budget change --------------------------------------------------------------------------------
export async function requestBudget(
  tx: Tx,
  deps: Deps,
  brandId: string,
  id: string,
  dailyBudgetMinor: number,
  requestedBy: NewApproval["requestedBy"],
): Promise<{ approval_id: string; budget: BudgetVerdict }> {
  const c = await loadCampaign(tx, id);
  if (!["created_paused", "active", "paused"].includes(c.status)) throw conflict(`Ad campaign is ${c.status}; edit the draft instead`);
  const verdict = await checkBudget(tx, deps.now(), { id: c.id, currentDailyMinor: c.daily_budget_minor, requestedDailyMinor: dailyBudgetMinor });
  if (verdict.outcome === "blocked") throw policyDenied("budget_blocked", verdict.reasons.join("; "), verdict);
  const a = await requestApproval(tx, deps, {
    brandId,
    action: verdict.action,
    title: `Change "${c.name}" daily budget ${c.daily_budget_minor} → ${dailyBudgetMinor}${verdict.outcome === "over_cap" ? " (over cap)" : ""}`,
    payload: { brand_id: brandId, ad_campaign_id: c.id, from_daily_minor: c.daily_budget_minor, daily_budget_minor: dailyBudgetMinor, verdict: verdict.outcome },
    requestedBy,
    targetType: "ad_campaign",
    targetId: c.id,
  });
  await audit(tx, { brandId, actorKind: "system", action: "ads.budget_requested", targetType: "ad_campaign", targetId: c.id, metadata: { approval_id: a.id, outcome: verdict.outcome } });
  return { approval_id: a.id, budget: verdict };
}

export async function onBudgetApproved(tx: Tx, deps: Deps, approval: { brand_id: string | null; action: string }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const c = await loadCampaign(tx, String(p.ad_campaign_id));
  if (c.daily_budget_minor !== Number(p.from_daily_minor)) throw new Error("Budget changed since the request; ask again");
  const requested = Number(p.daily_budget_minor);
  if (approval.action === "ads.set_budget") {
    // A within-caps approval does not cover a request that is now over cap (spend moved meanwhile).
    const verdict = await checkBudget(tx, deps.now(), { id: c.id, currentDailyMinor: c.daily_budget_minor, requestedDailyMinor: requested });
    if (verdict.outcome !== "within_caps") throw new Error(`Budget is no longer within caps: ${"reasons" in verdict ? verdict.reasons.join("; ") : ""}`);
  }
  if (c.external_campaign_id) {
    const { creds } = await adCreds(tx, deps, brandId, c);
    await deps.meta.updateAdCampaign(creds, c.external_campaign_id, { dailyBudgetMinor: requested });
  }
  await tx.query("UPDATE ad_campaigns SET daily_budget_minor = $2 WHERE id = $1", [c.id, requested]);
  await audit(tx, { brandId, actorKind: "system", action: "ads.budget_changed", targetType: "ad_campaign", targetId: c.id, metadata: { from: c.daily_budget_minor, to: requested } });
  return { daily_budget_minor: requested };
}

// Pause (always allowed, no approval) ------------------------------------------------------------
export async function pauseAdCampaign(tx: Tx, deps: Deps, brandId: string, id: string, actor: { kind: string; id: string }): Promise<{ id: string; status: string }> {
  const c = await loadCampaign(tx, id);
  if (c.status === "paused" || c.status === "created_paused") return { id, status: c.status };
  if (c.status !== "active") throw conflict(`Ad campaign is ${c.status}; nothing is running`);
  if (c.external_campaign_id) {
    const { creds } = await adCreds(tx, deps, brandId, c);
    try {
      await deps.meta.updateAdCampaign(creds, c.external_campaign_id, { status: "PAUSED" });
    } catch (e) {
      // Do not claim it is paused when Meta did not confirm; the caller must retry.
      throw new HttpError(502, "upstream_error", `Meta did not confirm the pause: ${(e as Error).message}`);
    }
  }
  await tx.query("UPDATE ad_campaigns SET status = 'paused' WHERE id = $1", [id]);
  await audit(tx, { brandId, actorKind: actor.kind as "user", actorId: actor.id, action: "ads.campaign_paused", targetType: "ad_campaign", targetId: id });
  return { id, status: "paused" };
}
