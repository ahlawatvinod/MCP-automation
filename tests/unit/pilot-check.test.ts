import { describe, expect, it } from "vitest";
import { evaluatePilot, isOutbound, type PilotSnapshot } from "../../scripts/pilot-check.ts";

const base = (): PilotSnapshot => ({
  brand: { id: "b", slug: "mikxx", name: "Mikxx", website_url: "https://mikxx.com" },
  outboundTransport: "dry_run",
  integrations: [{ provider: "whatsapp", activation_state: "disabled", status: "not_configured", live_approved: false }],
  adBudget: { daily_cap_minor: 0, monthly_cap_minor: 0 },
  publishedPosts: 0, runningCampaigns: 0, activeAdCampaigns: 0, outboundWorkflowsEnabled: [],
  superadmins: 1, consentPolicy: false, approvedKbDocs: 0, approvedTemplates: { utility: 0, marketing: 0 },
  liveChecks: {}, workflowTests: null, signoffs: {},
});
const gate = (gates: { key: string; ok: boolean }[], key: string) => gates.find((g) => g.key === key)?.ok;

describe("pilot check", () => {
  it("holds every safety gate for a freshly seeded brand and opens no go-live gate", () => {
    const { safety, golive } = evaluatePilot(base());
    expect(safety.every((g) => g.ok)).toBe(true);
    expect(golive.every((g) => !g.ok)).toBe(true);
  });

  it("flags live transport, unapproved live integrations, spend caps and public activity", () => {
    const s = base();
    s.outboundTransport = "live";
    s.integrations = [{ provider: "whatsapp", activation_state: "live", status: "live_verified", live_approved: false }];
    s.adBudget = { daily_cap_minor: 100_000, monthly_cap_minor: 0 };
    s.publishedPosts = 1;
    const { safety } = evaluatePilot(s);
    expect(gate(safety, "transport")).toBe(false);
    expect(gate(safety, "integrations_not_live")).toBe(false);
    expect(gate(safety, "ad_spend_zero")).toBe(false);
    expect(gate(safety, "nothing_published")).toBe(false);
  });

  it("counts only passed live checks and a recorded sign-off", () => {
    const s = base();
    s.liveChecks = { "meta.whoami": { ok: false, status: "skipped" }, "anthropic.reply": { ok: true, status: "passed" } };
    const { golive } = evaluatePilot(s);
    expect(gate(golive, "live_meta")).toBe(false);
    expect(gate(golive, "live_anthropic")).toBe(true);
    expect(gate(golive, "signoff")).toBe(false);
  });

  it("treats messaging, publishing and ads as outbound and internal work as not", () => {
    expect(isOutbound(["internal"])).toBe(false);
    expect(isOutbound(["internal", "anthropic"])).toBe(false);
    expect(isOutbound(["whatsapp"])).toBe(true);
    expect(isOutbound(["meta_marketing"])).toBe(true);
  });
});
