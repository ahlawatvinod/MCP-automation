import { describe, expect, it } from "vitest";
import {
  campaignAction,
  checkDecision,
  evaluateBudget,
  isFullyApproved,
  postCheckModel,
  preCheckInbound,
  roleAllows,
  ruleFor,
  scopesAllow,
} from "@mikxx/core";

const now = new Date("2026-12-17T10:00:00Z");
const base = {
  requesterKind: "user",
  requesterId: "u1",
  deciderId: "u2",
  deciderIsSuperadmin: false,
  deciderCanApprove: true,
  priorApproverIds: [] as string[],
  status: "pending",
  expiresAt: new Date(now.getTime() + 3600_000),
  now,
};

describe("approval rules", () => {
  it("never lets requesters approve their own request", () => {
    expect(checkDecision({ ...base, deciderId: "u1" })).toEqual({ ok: false, reason: "Requester cannot approve their own request" });
    // A person acting through Claude (OAuth, recorded as kind "mcp" with their user id) cannot approve their own request.
    expect(checkDecision({ ...base, requesterKind: "mcp", deciderId: "u1" }).ok).toBe(false);
    // A static MCP key id is never a person, so another approver is unaffected.
    expect(checkDecision({ ...base, requesterKind: "mcp", requesterId: "key-1" }).ok).toBe(true);
  });
  it("rejects double votes, expired and closed requests, and non-approvers", () => {
    expect(checkDecision({ ...base, priorApproverIds: ["u2"] }).ok).toBe(false);
    expect(checkDecision({ ...base, expiresAt: new Date(now.getTime() - 1) }).ok).toBe(false);
    expect(checkDecision({ ...base, status: "executed" }).ok).toBe(false);
    expect(checkDecision({ ...base, deciderCanApprove: false }).ok).toBe(false);
    expect(checkDecision(base)).toEqual({ ok: true });
  });
  it("applies the two-person rule and superadmin requirement", () => {
    const activate = ruleFor("ads.activate");
    expect(activate.approvals).toBe(2);
    expect(isFullyApproved(activate, ["a"], false)).toBe(false);
    expect(isFullyApproved(activate, ["a", "a"], false)).toBe(false);
    expect(isFullyApproved(activate, ["a", "b"], false)).toBe(true);
    const live = ruleFor("integration.activate_live");
    expect(isFullyApproved(live, ["a", "b"], false)).toBe(false);
    expect(isFullyApproved(live, ["a", "b"], true)).toBe(true);
  });
  it("fails closed for unknown actions", () => {
    expect(ruleFor("something.new")).toMatchObject({ risk: "high", approvals: 1 });
  });
  it("escalates large campaigns", () => {
    expect(campaignAction(100)).toBe("campaign.launch");
    expect(campaignAction(5001)).toBe("campaign.launch_large");
  });
});

describe("budget guard", () => {
  const caps = { dailyCapMinor: 500_000, monthlyCapMinor: 10_000_000, perChangeMaxPct: 20 };
  const req = { currentDailyMinor: 0, requestedDailyMinor: 200_000, otherActiveDailyMinor: 0, monthSpentMinor: 0, daysLeftInMonth: 10 };
  it("allows spend within caps", () => expect(evaluateBudget(caps, req).outcome).toBe("within_caps"));
  it("blocks all spend when caps are zero", () => expect(evaluateBudget({ ...caps, dailyCapMinor: 0 }, req).outcome).toBe("blocked"));
  it("flags daily, monthly and step-size overruns", () => {
    expect(evaluateBudget(caps, { ...req, requestedDailyMinor: 600_000 }).outcome).toBe("over_cap");
    expect(evaluateBudget(caps, { ...req, monthSpentMinor: 9_000_000 }).outcome).toBe("over_cap");
    expect(evaluateBudget(caps, { ...req, currentDailyMinor: 100_000, requestedDailyMinor: 150_000 }).outcome).toBe("over_cap");
  });
  it("rejects fractional or negative amounts", () => {
    expect(evaluateBudget(caps, { ...req, requestedDailyMinor: -1 }).outcome).toBe("blocked");
    expect(evaluateBudget(caps, { ...req, requestedDailyMinor: 10.5 }).outcome).toBe("blocked");
  });
});

describe("escalation", () => {
  it("routes refunds, legal threats, safety and human requests to people", () => {
    expect(preCheckInbound("I want a refund now")).toMatchObject({ escalate: true, reason: "payment_or_refund" });
    expect(preCheckInbound("I will go to consumer forum")).toMatchObject({ escalate: true, reason: "complaint_or_legal" });
    expect(preCheckInbound("can I talk to a real person")).toMatchObject({ escalate: true, reason: "customer_requested_human" });
    expect(preCheckInbound("what are your opening hours?").escalate).toBe(false);
  });
  it("escalates low-confidence or flagged model answers", () => {
    expect(postCheckModel({ confidence: 0.3, needs_human: false, intent: "x" }).reason).toBe("low_confidence");
    expect(postCheckModel({ confidence: 0.95, needs_human: true, intent: "x" }).reason).toBe("model_flagged");
    expect(postCheckModel({ confidence: 0.95, needs_human: false, intent: "x" }).escalate).toBe(false);
  });
});

describe("RBAC", () => {
  it("keeps approval rights with approvers and admins only", () => {
    expect(roleAllows("approver", "approvals.decide")).toBe(true);
    expect(roleAllows("brand_admin", "approvals.decide")).toBe(true);
    expect(roleAllows("marketer", "approvals.decide")).toBe(false);
    expect(roleAllows("support_agent", "campaigns.write")).toBe(false);
  });
  it("never grants machine keys approval or credential rights, even with *", () => {
    expect(scopesAllow(["*"], "approvals.decide")).toBe(false);
    expect(scopesAllow(["*"], "credentials.manage")).toBe(false);
    expect(scopesAllow(["campaigns.write"], "campaigns.write")).toBe(true);
  });
});
