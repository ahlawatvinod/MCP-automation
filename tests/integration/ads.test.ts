import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, decideApproval, seedChannel, setIntegration, setLiveMode, storeCred } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  h.meta.calls = [];
  h.clock.now = new Date("2026-12-10T06:00:00Z"); // 22 days left in December
});

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const admin = await createUser(h, "admin@alpha.test");
  const marketer = await createUser(h, "m@alpha.test");
  const ap1 = await createUser(h, "a1@alpha.test");
  const ap2 = await createUser(h, "a2@alpha.test");
  const root = await createUser(h, "root@mikxx.test", { superadmin: true });
  const root2 = await createUser(h, "root2@mikxx.test", { superadmin: true });
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, marketer.id, brand, "marketer");
  await addMember(h, ap1.id, brand, "approver");
  await addMember(h, ap2.id, brand, "approver");
  await storeCred(h, brand, admin.token, "meta_marketing", "EAAG-ads-token-test");
  const account = await seedChannel(h, brand, "ad_account", "act_123");
  return { brand, admin, marketer, ap1, ap2, root, root2, account };
}

async function setCaps(s: Awaited<ReturnType<typeof setup>>, daily: number, monthly: number) {
  const r = await h.app.inject({ method: "PUT", url: `/v1/brands/${s.brand}/ads/budget`, headers: bearer(s.marketer.token), payload: { daily_cap_minor: daily, monthly_cap_minor: monthly } });
  expect(r.statusCode).toBe(202);
  // budget.set_caps needs a superadmin: a brand approver alone is not enough.
  const byApprover = await decideApproval(h, s.brand, r.json().approval_id, s.ap1.token);
  expect(byApprover.json().status).toBe("pending");
  const byRoot = await decideApproval(h, s.brand, r.json().approval_id, s.root.token);
  expect(byRoot.json().status).toBe("executed");
}

async function draft(s: Awaited<ReturnType<typeof setup>>, daily: number) {
  const r = await h.app.inject({
    method: "POST",
    url: `/v1/brands/${s.brand}/ads/campaigns`,
    headers: bearer(s.marketer.token),
    payload: { ad_account_id: s.account, name: "Winter leads", objective: "OUTCOME_LEADS", daily_budget_minor: daily },
  });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

const url = (s: { brand: string }, id: string, action: string) => `/v1/brands/${s.brand}/ads/campaigns/${id}/${action}`;

describe("ads", () => {
  it("blocks everything while caps are zero", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_marketing", "sandbox");
    const id = await draft(s, 50_000);
    const r = await h.app.inject({ method: "POST", url: url(s, id, "request-create"), headers: bearer(s.marketer.token) });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("policy.budget_blocked");
    expect(h.meta.calls).toHaveLength(0);
  });

  it("creates PAUSED after approval and never activates without two approvals and live mode", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_marketing", "sandbox");
    await setCaps(s, 100_000, 3_000_000);
    const id = await draft(s, 50_000);
    const create = await h.app.inject({ method: "POST", url: url(s, id, "request-create"), headers: bearer(s.marketer.token) });
    expect(create.statusCode).toBe(202);
    expect(h.meta.calls).toHaveLength(0);
    const ok = await decideApproval(h, s.brand, create.json().approval_id, s.ap1.token);
    expect(ok.json().status).toBe("executed");
    const created = h.meta.calls.find((c) => c.method === "createPausedAdCampaign");
    expect(created?.args).toEqual([{ accessToken: "EAAG-ads-token-test" }, "act_123", { name: "Winter leads", objective: "OUTCOME_LEADS", dailyBudgetMinor: 50_000 }]);
    let row = (await h.owner.query("SELECT status, external_campaign_id FROM ad_campaigns WHERE id = $1", [id])).rows[0];
    expect(row.status).toBe("created_paused");

    // Sandbox with a real (non-sandbox) ad account: activation is refused outright.
    const refused = await h.app.inject({ method: "POST", url: url(s, id, "request-activate"), headers: bearer(s.marketer.token) });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe("policy.ads_not_live");

    await setIntegration(h, s.brand, "meta_marketing", "live", "live_verified");
    await setLiveMode(h, true);
    const act = await h.app.inject({ method: "POST", url: url(s, id, "request-activate"), headers: bearer(s.marketer.token) });
    expect(act.statusCode).toBe(202);
    const first = await decideApproval(h, s.brand, act.json().approval_id, s.ap1.token);
    expect(first.json().status).toBe("pending"); // two-person rule
    expect(h.meta.calls.some((c) => c.method === "updateAdCampaign")).toBe(false);
    const second = await decideApproval(h, s.brand, act.json().approval_id, s.ap2.token);
    expect(second.json().status).toBe("executed");
    expect(h.meta.calls.find((c) => c.method === "updateAdCampaign")?.args[2]).toEqual({ status: "ACTIVE" });
    row = (await h.owner.query("SELECT status FROM ad_campaigns WHERE id = $1", [id])).rows[0];
    expect(row.status).toBe("active");

    // Pause is immediate and needs no approval.
    const pause = await h.app.inject({ method: "POST", url: url(s, id, "pause"), headers: bearer(s.marketer.token) });
    expect(pause.json()).toMatchObject({ status: "paused" });
    expect(h.meta.calls.at(-1)?.args[2]).toEqual({ status: "PAUSED" });
    expect(await auditActions(h, s.brand)).toEqual(expect.arrayContaining(["ads.campaign_created_paused", "ads.campaign_activated", "ads.campaign_paused"]));
  });

  it("an activation approved while live mode is off fails instead of spending", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_marketing", "live", "live_verified");
    await setLiveMode(h, true);
    await setCaps(s, 100_000, 3_000_000);
    const id = await draft(s, 50_000);
    const create = await h.app.inject({ method: "POST", url: url(s, id, "request-create"), headers: bearer(s.marketer.token) });
    await decideApproval(h, s.brand, create.json().approval_id, s.ap1.token);
    const act = await h.app.inject({ method: "POST", url: url(s, id, "request-activate"), headers: bearer(s.marketer.token) });
    await setLiveMode(h, false); // emergency: live mode switched off before the second vote
    await decideApproval(h, s.brand, act.json().approval_id, s.ap1.token);
    const last = await decideApproval(h, s.brand, act.json().approval_id, s.ap2.token);
    expect(last.json().status).toBe("failed");
    expect(h.meta.calls.some((c) => c.method === "updateAdCampaign")).toBe(false);
    expect((await h.owner.query("SELECT status FROM ad_campaigns WHERE id = $1", [id])).rows[0].status).toBe("created_paused");
  });

  it("routes budget changes through the guard: within caps, over cap (superadmin), blocked", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_marketing", "sandbox");
    await setCaps(s, 100_000, 3_000_000);
    const id = await draft(s, 50_000);
    const create = await h.app.inject({ method: "POST", url: url(s, id, "request-create"), headers: bearer(s.marketer.token) });
    await decideApproval(h, s.brand, create.json().approval_id, s.ap1.token);

    // +10%: within caps → ads.set_budget, one approver.
    const small = await h.app.inject({ method: "POST", url: url(s, id, "request-budget"), headers: bearer(s.marketer.token), payload: { daily_budget_minor: 55_000 } });
    expect(small.statusCode).toBe(202);
    expect(small.json().budget.outcome).toBe("within_caps");
    expect((await decideApproval(h, s.brand, small.json().approval_id, s.ap1.token)).json().status).toBe("executed");
    expect(h.meta.calls.at(-1)).toMatchObject({ method: "updateAdCampaign", args: [{ accessToken: "EAAG-ads-token-test" }, expect.any(String), { dailyBudgetMinor: 55_000 }] });

    // Above the daily cap → over_cap: two approvals including a superadmin.
    const big = await h.app.inject({ method: "POST", url: url(s, id, "request-budget"), headers: bearer(s.marketer.token), payload: { daily_budget_minor: 120_000 } });
    expect(big.statusCode).toBe(202);
    expect(big.json().budget.outcome).toBe("over_cap");
    const ap = await h.owner.query("SELECT action, required_approvals FROM approval_requests WHERE id = $1", [big.json().approval_id]);
    expect(ap.rows[0]).toMatchObject({ action: "ads.set_budget_over_cap", required_approvals: 2 });
    await decideApproval(h, s.brand, big.json().approval_id, s.ap1.token);
    const twoBrandApprovers = await decideApproval(h, s.brand, big.json().approval_id, s.ap2.token);
    expect(twoBrandApprovers.json().status).toBe("pending"); // still needs a superadmin
    expect((await decideApproval(h, s.brand, big.json().approval_id, s.root.token)).json().status).toBe("executed");

    // Negative/non-integer budgets are rejected by validation.
    const bad = await h.app.inject({ method: "POST", url: url(s, id, "request-budget"), headers: bearer(s.marketer.token), payload: { daily_budget_minor: -1 } });
    expect(bad.statusCode).toBe(400);
  });

  it("GET budget reports caps and usage; viewers cannot change anything", async () => {
    const s = await setup();
    const viewer = await createUser(h, "v@alpha.test");
    await addMember(h, viewer.id, s.brand, "viewer");
    const r = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/ads/budget`, headers: bearer(viewer.token) });
    expect(r.json()).toMatchObject({ daily_cap_minor: 0, monthly_cap_minor: 0, days_left_in_month: 22 });
    expect(r.json().spent_today_minor).toBe(0);
    // Today's spend (brand timezone) comes from the read-only insights sync; other days do not count.
    for (const [day, spend] of [["2026-12-10", 12_500], ["2026-12-09", 99_000]] as const)
      await h.owner.query("INSERT INTO ad_insights_daily (brand_id, channel_account_id, external_campaign_id, day, currency, spend_minor) VALUES ($1,$2,'c1',$3,'INR',$4)", [s.brand, s.account, day, spend]);
    const after = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/ads/budget`, headers: bearer(viewer.token) });
    expect(after.json().spent_today_minor).toBe(12_500);
    const put = await h.app.inject({ method: "PUT", url: `/v1/brands/${s.brand}/ads/budget`, headers: bearer(viewer.token), payload: { daily_cap_minor: 1, monthly_cap_minor: 2 } });
    expect(put.statusCode).toBe(403);
  });
});
