import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processCampaignJob } from "../../apps/api/src/services/campaigns.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, decideApproval, seedChannel, seedContact, seedMarketingSends, seedTemplate, setIntegration } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
});

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const marketer = await createUser(h, "m@alpha.test");
  const approver = await createUser(h, "a@alpha.test");
  await addMember(h, marketer.id, brand, "marketer");
  await addMember(h, approver.id, brand, "approver");
  const template = await seedTemplate(h, brand);
  // WhatsApp in sandbox: only registered test numbers may receive anything.
  await setIntegration(h, brand, "whatsapp", "sandbox");
  await seedChannel(h, brand, "whatsapp_phone", "1111", { testRecipients: ["+919800000001", "+919800000002"] });
  const ok1 = await seedContact(h, brand, { phone: "+919800000001", consent: "granted", tags: ["vip"] });
  const ok2 = await seedContact(h, brand, { phone: "+919800000002", consent: "granted", tags: ["vip"] });
  await seedContact(h, brand, { phone: "+919800000003", tags: ["vip"] }); // no consent
  await seedContact(h, brand, { phone: "+919800000004", consent: "revoked", tags: ["vip"] });
  await seedContact(h, brand, { phone: "+919800000005", consent: "granted", optedOut: true, tags: ["vip"] });
  const capped = await seedContact(h, brand, { phone: "+919800000006", consent: "granted", tags: ["vip"] });
  await seedMarketingSends(h, brand, capped, 2);
  await seedContact(h, brand, { phone: null, consent: "granted", tags: ["vip"] });
  await seedContact(h, brand, { phone: "+919800000008", consent: "granted", tags: ["other"] }); // filtered out by tag
  return { brand, marketer, approver, template, ok1, ok2 };
}

async function draft(brand: string, token: string, template: string) {
  const r = await h.app.inject({
    method: "POST",
    url: `/v1/brands/${brand}/campaigns`,
    headers: bearer(token),
    payload: { name: "Diwali", template_id: template, audience_filter: { tags: ["vip"] } },
  });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

describe("campaigns", () => {
  it("previews the audience with exclusions by reason", async () => {
    const s = await setup();
    const id = await draft(s.brand, s.marketer.token, s.template);
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/preview-audience`, headers: bearer(s.marketer.token) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      total: 7,
      eligible: 2,
      excluded: { no_marketing_consent: 2, opted_out: 1, frequency_cap: 1, missing_phone: 1 },
    });
  });

  it("refuses non-marketing or unapproved templates", async () => {
    const s = await setup();
    const utility = await seedTemplate(h, s.brand, { name: "otp", category: "UTILITY" });
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns`, headers: bearer(s.marketer.token), payload: { name: "x", template_id: utility } });
    expect(r.statusCode).toBe(422);
    const pending = await seedTemplate(h, s.brand, { name: "promo2", status: "PENDING" });
    const id = await draft(s.brand, s.marketer.token, pending);
    const launch = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/request-launch`, headers: bearer(s.marketer.token) });
    expect(launch.statusCode).toBe(422);
    expect(launch.json().error.code).toBe("policy.template_not_approved");
  });

  it("launches only after approval, sends to eligible contacts once, and is idempotent", async () => {
    const s = await setup();
    const id = await draft(s.brand, s.marketer.token, s.template);
    const req = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/request-launch`, headers: bearer(s.marketer.token) });
    expect(req.statusCode).toBe(202);
    const approvalId = req.json().approval_id;
    expect(h.queue.take("campaigns")).toHaveLength(0); // nothing queued before approval

    // The requester cannot approve their own launch.
    expect((await decideApproval(h, s.brand, approvalId, s.marketer.token)).statusCode).toBe(403);
    const ok = await decideApproval(h, s.brand, approvalId, s.approver.token);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe("executed");
    const jobs = h.queue.take("campaigns");
    expect(jobs).toHaveLength(1);

    await processCampaignJob(h.deps, jobs[0]!.data);
    expect((await h.owner.query("SELECT status FROM campaigns WHERE id = $1", [id])).rows[0].status).toBe("completed");
    const recips = await h.owner.query("SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = $1 ORDER BY status", [id]);
    const sent = recips.rows.filter((r) => r.status === "queued" || r.status === "sent");
    expect(sent).toHaveLength(2);
    expect(recips.rows.filter((r) => r.status === "skipped").map((r) => r.skip_reason).sort()).toEqual(["frequency_cap", "missing_phone", "no_marketing_consent", "no_marketing_consent", "opted_out"]);
    // Real messaging service queued exactly two outbound marketing messages tied to the campaign.
    const msgs = await h.owner.query("SELECT status, sent_by_kind FROM messages WHERE campaign_id = $1", [id]);
    expect(msgs.rows).toHaveLength(2);
    expect(msgs.rows.every((m) => m.sent_by_kind === "campaign" && m.status === "queued")).toBe(true);

    // Running the job again sends nothing new.
    await processCampaignJob(h.deps, { brandId: s.brand, campaignId: id });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [id])).rows[0].n).toBe(2);
    const actions = await auditActions(h, s.brand);
    expect(actions).toEqual(expect.arrayContaining(["campaign.created", "approval.requested", "approval.executed", "campaign.started", "campaign.completed"]));
  });

  it("re-checks policy per recipient at send time", async () => {
    const s = await setup();
    const id = await draft(s.brand, s.marketer.token, s.template);
    const req = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/request-launch`, headers: bearer(s.marketer.token) });
    await decideApproval(h, s.brand, req.json().approval_id, s.approver.token);
    // ok2 opts out after approval: the send-time check must skip them.
    await h.owner.query("UPDATE contacts SET opted_out_at = now() WHERE id = $1", [s.ok2]);
    await processCampaignJob(h.deps, h.queue.take("campaigns")[0]!.data);
    const r = await h.owner.query("SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = $1 AND contact_id = $2", [id, s.ok2]);
    expect(r.rows[0]).toMatchObject({ status: "skipped", skip_reason: "opted_out" });
  });

  it("pause stops dispatch; rejected approval returns the campaign to rejected", async () => {
    const s = await setup();
    const id = await draft(s.brand, s.marketer.token, s.template);
    const req = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/request-launch`, headers: bearer(s.marketer.token) });
    await decideApproval(h, s.brand, req.json().approval_id, s.approver.token);
    const pause = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id}/pause`, headers: bearer(s.marketer.token) });
    expect(pause.statusCode).toBe(200);
    await processCampaignJob(h.deps, h.queue.take("campaigns")[0]!.data);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [id])).rows[0].n).toBe(0);

    const id2 = await draft(s.brand, s.marketer.token, s.template);
    const req2 = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/campaigns/${id2}/request-launch`, headers: bearer(s.marketer.token) });
    await decideApproval(h, s.brand, req2.json().approval_id, s.approver.token, "reject");
    const got = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/campaigns/${id2}`, headers: bearer(s.marketer.token) });
    expect(got.json().status).toBe("rejected");
    expect(h.queue.take("campaigns")).toHaveLength(0);
  });

  it("isolates campaigns between brands", async () => {
    const s = await setup();
    const id = await draft(s.brand, s.marketer.token, s.template);
    const other = await createBrandB(h, "beta");
    const outsider = await createUser(h, "x@beta.test");
    await addMember(h, outsider.id, other, "brand_admin");
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/campaigns/${id}`, headers: bearer(outsider.token) })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${other}/campaigns/${id}`, headers: bearer(outsider.token) })).statusCode).toBe(404);
  });
});
