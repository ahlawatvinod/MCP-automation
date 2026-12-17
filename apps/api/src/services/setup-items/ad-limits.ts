import { z } from "zod";
import { one } from "../../db.ts";
import { badRequest, policyDenied } from "../../errors.ts";
import { parse } from "../../http.ts";
import { getCaps, requestSetCaps, spendSnapshot } from "../ads.ts";
import { registerSetupItem, type SetupItem, type SetupState } from "../setup.ts";
import { result } from "./common.ts";

/** Ad spend caps: shows ad_budgets and usage; "configure" is the existing budget.set_caps approval. */
const Minor = z.coerce.number().int().min(0).max(1e13);
const Caps = z
  .object({
    daily_cap_minor: Minor,
    monthly_cap_minor: Minor,
    per_change_max_pct: z.coerce.number().int().min(1).max(100).default(20),
    currency: z.string().trim().regex(/^[A-Z]{3}$/).default("INR"),
    justification: z.string().max(2000).optional(),
  })
  .strict();

const adLimitsItem: SetupItem = {
  id: "ad-limits",
  scope: "brand",
  group: "ads",
  title: "Advertising spend limits",
  order: 180,
  permission: "ads.write",
  async actions(ctx) {
    const c = await getCaps(ctx.tx);
    return [
      {
        id: "configure",
        label: "Request new caps",
        needs_approval: true,
        fields: [
          { name: "daily_cap_minor", label: "Daily cap (minor units)", type: "number", required: true, value: c.dailyCapMinor },
          { name: "monthly_cap_minor", label: "Monthly cap (minor units)", type: "number", required: true, value: c.monthlyCapMinor },
          { name: "per_change_max_pct", label: "Max change per step (%)", type: "number", value: c.perChangeMaxPct },
          { name: "currency", label: "Currency", type: "text", value: c.currency },
          { name: "justification", label: "Why", type: "textarea" },
        ],
      },
    ];
  },
  async status(ctx) {
    const c = await getCaps(ctx.tx);
    const snap = await spendSnapshot(ctx.tx, ctx.deps.now());
    const pending = await one<{ id: string }>(ctx.tx, "SELECT id FROM approval_requests WHERE action = 'budget.set_caps' AND status = 'pending' LIMIT 1");
    const state: SetupState = pending ? "pending_approval" : c.dailyCapMinor > 0 && c.monthlyCapMinor > 0 ? "connected" : "not_started";
    return {
      state,
      summary: c.dailyCapMinor || c.monthlyCapMinor ? `Daily ${c.dailyCapMinor} · monthly ${c.monthlyCapMinor} (${c.currency} minor units)` : "Caps are 0: no ad spend allowed",
      masked: {
        currency: c.currency,
        daily_cap_minor: String(c.dailyCapMinor),
        monthly_cap_minor: String(c.monthlyCapMinor),
        per_change_max_pct: String(c.perChangeMaxPct),
        active_daily_minor: String(snap.otherActiveDailyMinor),
        month_spent_minor: String(snap.monthSpentMinor),
      },
      last_sync_at: null,
      last_test_at: null,
      error: null,
      permissions: null,
    };
  },
  async run(ctx, action, input) {
    if (action !== "configure") throw badRequest(`Unsupported action ${action}`);
    const body = parse(Caps, input);
    if (body.daily_cap_minor > body.monthly_cap_minor) throw policyDenied("invalid_caps", "Daily cap cannot exceed the monthly cap");
    const { justification, ...caps } = body;
    const out = await requestSetCaps(ctx.tx, ctx.deps, ctx.brandId!, caps, ctx.principal, justification || undefined);
    return result(true, "pending_approval", "Sent for superadmin approval", undefined, out.approval_id);
  },
};

registerSetupItem(adLimitsItem);
