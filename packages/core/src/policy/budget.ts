/**
 * Ad spend guard. Amounts are minor units (paise for INR). A cap of 0 means no spend allowed.
 */
export interface BudgetCaps {
  dailyCapMinor: number;
  monthlyCapMinor: number;
  perChangeMaxPct: number;
}

export interface BudgetRequest {
  currentDailyMinor: number; // this campaign's current daily budget (0 for new)
  requestedDailyMinor: number; // proposed daily budget
  otherActiveDailyMinor: number; // sum of the brand's other active campaigns' daily budgets
  monthSpentMinor: number; // brand spend so far this month
  daysLeftInMonth: number; // including today
}

export type BudgetVerdict =
  | { outcome: "within_caps"; action: "ads.set_budget" }
  | { outcome: "over_cap"; action: "ads.set_budget_over_cap"; reasons: string[] }
  | { outcome: "blocked"; reasons: string[] };

export function evaluateBudget(caps: BudgetCaps, r: BudgetRequest): BudgetVerdict {
  if (r.requestedDailyMinor < 0 || !Number.isInteger(r.requestedDailyMinor)) {
    return { outcome: "blocked", reasons: ["Budget must be a non-negative integer in minor units"] };
  }
  if (caps.dailyCapMinor === 0 || caps.monthlyCapMinor === 0) {
    return { outcome: "blocked", reasons: ["No ad budget is configured for this brand (caps are 0)"] };
  }
  const reasons: string[] = [];
  const totalDaily = r.otherActiveDailyMinor + r.requestedDailyMinor;
  if (totalDaily > caps.dailyCapMinor) reasons.push(`Daily total ${totalDaily} exceeds cap ${caps.dailyCapMinor}`);
  const projectedMonth = r.monthSpentMinor + totalDaily * Math.max(r.daysLeftInMonth, 1);
  if (projectedMonth > caps.monthlyCapMinor) reasons.push(`Projected month ${projectedMonth} exceeds cap ${caps.monthlyCapMinor}`);
  if (r.currentDailyMinor > 0) {
    const changePct = (Math.abs(r.requestedDailyMinor - r.currentDailyMinor) / r.currentDailyMinor) * 100;
    if (changePct > caps.perChangeMaxPct) reasons.push(`Change of ${changePct.toFixed(1)}% exceeds ${caps.perChangeMaxPct}% per change`);
  }
  if (reasons.length) return { outcome: "over_cap", action: "ads.set_budget_over_cap", reasons };
  return { outcome: "within_caps", action: "ads.set_budget" };
}
