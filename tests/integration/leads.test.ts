import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestMetaLead, scoreLead } from "../../apps/api/src/services/leads.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, seedChannel, seedContact, storeCred } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => resetDb(h.owner));

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const admin = await createUser(h, "admin@alpha.test");
  const marketer = await createUser(h, "m@alpha.test");
  const agent = await createUser(h, "s@alpha.test");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, marketer.id, brand, "marketer");
  await addMember(h, agent.id, brand, "support_agent");
  return { brand, admin, marketer, agent };
}

async function consentRows(brand: string) {
  return (await h.owner.query("SELECT status, source, evidence FROM consent_events WHERE brand_id = $1", [brand])).rows;
}

describe("leads", () => {
  it("captures a lead, upserts the contact by phone, and scores it", async () => {
    const s = await setup();
    const r = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${s.brand}/leads`,
      headers: bearer(s.marketer.token),
      payload: { source: "website_form", contact: { phone: "98111 22233", name: "Asha", email: "asha@example.com" }, payload: { budget: "5L", city: "Pune" } },
    });
    expect(r.statusCode).toBe(201);
    const body = r.json();
    // base 10 + phone 20 + email 10 + name 5 + form 10 + budget 10 + city 10 = 75 → qualified
    expect(body.lead).toMatchObject({ score: 75, status: "qualified", source: "website_form" });
    const contact = await h.owner.query("SELECT phone_e164, lead_score FROM contacts WHERE id = $1", [body.contact_id]);
    expect(contact.rows[0]).toMatchObject({ phone_e164: "+919811122233", lead_score: 75 });
    // No consent was given, so none is recorded.
    expect(await consentRows(s.brand)).toHaveLength(0);

    // Same person again: same contact, new lead.
    const again = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/leads`, headers: bearer(s.marketer.token), payload: { source: "manual", contact: { phone: "+919811122233" } } });
    expect(again.json().contact_id).toBe(body.contact_id);

    const score = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/leads/${body.lead_id}/score`, headers: bearer(s.marketer.token) });
    expect(score.statusCode).toBe(200);
    expect(score.json().reasons).toContain("phone +20");
  });

  it("records consent only with evidence", async () => {
    const s = await setup();
    const noEvidence = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${s.brand}/leads`,
      headers: bearer(s.marketer.token),
      payload: { source: "website_form", contact: { phone: "+919811100001" }, consent: { marketing: true } },
    });
    expect(noEvidence.statusCode).toBe(400);
    const withEvidence = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${s.brand}/leads`,
      headers: bearer(s.marketer.token),
      payload: { source: "website_form", contact: { phone: "+919811100001" }, consent: { marketing: true, evidence: { form: "contact-us", wording: "Send me offers on WhatsApp", ip: "203.0.113.9" } } },
    });
    expect(withEvidence.statusCode).toBe(201);
    expect(await consentRows(s.brand)).toEqual([expect.objectContaining({ status: "granted", source: "website_form" })]);
    // Support agents cannot create leads.
    const denied = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/leads`, headers: bearer(s.agent.token), payload: { source: "manual", contact: { phone: "+919811100002" } } });
    expect(denied.statusCode).toBe(403);
  });

  it("ingests a Meta lead with the page token, idempotently, without assuming consent", async () => {
    const s = await setup();
    const cred = await storeCred(h, s.brand, s.admin.token, "meta_app", "EAAG-page-token-test");
    await seedChannel(h, s.brand, "facebook_page", "PAGE1");
    const first = await ingestMetaLead(h.deps, s.brand, { leadgenId: "L1", formId: "F1", pageId: "PAGE1" });
    expect(first).toMatchObject({ created: true, consent_recorded: false });
    expect(h.meta.calls.find((c) => c.method === "getLead")?.args[0]).toEqual({ accessToken: "EAAG-page-token-test" });
    const dup = await ingestMetaLead(h.deps, s.brand, { leadgenId: "L1", formId: "F1", pageId: "PAGE1" });
    expect(dup).toMatchObject({ created: false, lead_id: first.lead_id });
    expect(h.meta.calls.filter((c) => c.method === "getLead")).toHaveLength(1);
    expect(await consentRows(s.brand)).toHaveLength(0);
    expect(cred.fingerprint).toBeTruthy();
  });

  it("records lead-ad consent only when the form's consent field is mapped and ticked", async () => {
    const s = await setup();
    await storeCred(h, s.brand, s.admin.token, "meta_app", "EAAG-page-token-test");
    await seedChannel(h, s.brand, "facebook_page", "PAGE1");
    await seedChannel(h, s.brand, "lead_form", "F2", { metadata: { consent_field: "whatsapp_offers" } });
    h.meta.getLead = async (_c, id) => ({
      id,
      created_time: "2026-12-01T10:00:00+0000",
      field_data: [
        { name: "full_name", values: ["Ravi"] },
        { name: "phone_number", values: ["+919822200000"] },
        { name: "whatsapp_offers", values: [id === "L2" ? "Yes" : "No"] },
      ],
    });
    try {
      const yes = await ingestMetaLead(h.deps, s.brand, { leadgenId: "L2", formId: "F2", pageId: "PAGE1" });
      expect(yes.consent_recorded).toBe(true);
      const no = await ingestMetaLead(h.deps, s.brand, { leadgenId: "L3", formId: "F2", pageId: "PAGE1" });
      expect(no.consent_recorded).toBe(false);
      const rows = await consentRows(s.brand);
      expect(rows).toHaveLength(1);
      expect(rows[0].evidence).toMatchObject({ form_id: "F2", leadgen_id: "L2", field: "whatsapp_offers", value: "Yes" });
    } finally {
      delete (h.meta as unknown as Record<string, unknown>).getLead;
    }
  });

  it("refuses a lead from a page the brand does not own", async () => {
    const s = await setup();
    const other = await createBrandB(h, "beta");
    await seedChannel(h, other, "facebook_page", "PAGE-B");
    await expect(ingestMetaLead(h.deps, s.brand, { leadgenId: "L9", formId: "F", pageId: "PAGE-B" })).rejects.toThrow(/not registered/);
  });

  it("scores with transparent rules capped at 100", () => {
    const r = scoreLead({ source: "whatsapp", hasPhone: true, hasEmail: true, hasName: true, marketingConsent: true, payload: { budget: 1, timeline: 1, city: 1, requirement: 1 } });
    expect(r.score).toBe(100);
  });
});

describe("crm", () => {
  it("moves stages with an activity log and reports the pipeline", async () => {
    const s = await setup();
    const c1 = await seedContact(h, s.brand, { phone: "+919800000001", score: 40 });
    await seedContact(h, s.brand, { phone: "+919800000002", score: 80 });
    const r = await h.app.inject({ method: "PATCH", url: `/v1/brands/${s.brand}/contacts/${c1}/stage`, headers: bearer(s.agent.token), payload: { crm_stage: "qualified", note: "called" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ crm_stage: "qualified", previous: "new" });
    const add = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/contacts/${c1}/activities`, headers: bearer(s.agent.token), payload: { kind: "task", summary: "Send brochure", due_at: "2026-12-20T10:00:00Z" } });
    expect(add.statusCode).toBe(201);
    const acts = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/contacts/${c1}/activities`, headers: bearer(s.agent.token) });
    expect(acts.json().items.map((a: { kind: string }) => a.kind).sort()).toEqual(["stage_change", "task"]);
    const pipe = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/crm/pipeline`, headers: bearer(s.agent.token) });
    const stages = Object.fromEntries(pipe.json().stages.map((x: { stage: string; count: number }) => [x.stage, x.count]));
    expect(stages).toMatchObject({ new: 1, qualified: 1, won: 0 });
    expect(await auditActions(h, s.brand)).toEqual(expect.arrayContaining(["crm.stage_changed", "crm.activity_added"]));
    const bad = await h.app.inject({ method: "PATCH", url: `/v1/brands/${s.brand}/contacts/${c1}/stage`, headers: bearer(s.agent.token), payload: { crm_stage: "bogus" } });
    expect(bad.statusCode).toBe(400);
  });
});
