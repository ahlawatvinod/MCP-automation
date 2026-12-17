import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { whatsappBrand } from "./worker-a-fixtures.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
});

describe("contacts", () => {
  it("normalises phones to E.164, rejects duplicates and bad numbers", async () => {
    const b = await whatsappBrand(h, "acme");
    const url = `/v1/brands/${b.brandId}/contacts`;
    const res = await h.app.inject({ method: "POST", url, headers: b.auth, payload: { phone: "098100 12345", name: "Ravi", tags: ["vip"] } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ phone_e164: "+919810012345", wa_id: "919810012345", name: "Ravi" });
    const dup = await h.app.inject({ method: "POST", url, headers: b.auth, payload: { phone: "+91 98100 12345" } });
    expect(dup.statusCode).toBe(409);
    const bad = await h.app.inject({ method: "POST", url, headers: b.auth, payload: { phone: "12345abc" } });
    expect(bad.statusCode).toBe(400);
    const list = (await h.app.inject({ method: "GET", url: `${url}?tag=vip`, headers: b.auth })).json();
    expect(list.items).toHaveLength(1);
    const search = (await h.app.inject({ method: "GET", url: `${url}?q=rav`, headers: b.auth })).json();
    expect(search.items).toHaveLength(1);
  });

  it("updates a contact and shows current consent per channel and purpose", async () => {
    const b = await whatsappBrand(h, "acme");
    const id = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: "+919800000001" } })).json().id;
    const patch = await h.app.inject({ method: "PATCH", url: `/v1/brands/${b.brandId}/contacts/${id}`, headers: b.auth, payload: { name: "Asha K", attributes: { city: "Pune" } } });
    expect(patch.json()).toMatchObject({ name: "Asha K", attributes: { city: "Pune" } });

    const consentUrl = `/v1/brands/${b.brandId}/contacts/${id}/consent`;
    const noEvidence = await h.app.inject({ method: "POST", url: consentUrl, headers: b.auth, payload: { channel: "whatsapp", purpose: "marketing", status: "granted", source: "admin" } });
    expect(noEvidence.statusCode).toBe(400);
    await h.app.inject({ method: "POST", url: consentUrl, headers: b.auth, payload: { channel: "whatsapp", purpose: "marketing", status: "granted", source: "website_form", evidence: { form_id: "f1" } } });
    await h.app.inject({ method: "POST", url: consentUrl, headers: b.auth, payload: { channel: "whatsapp", purpose: "marketing", status: "revoked", source: "admin" } });
    await h.app.inject({ method: "POST", url: consentUrl, headers: b.auth, payload: { channel: "email", purpose: "marketing", status: "granted", source: "checkout", evidence: { order: "o1" } } });

    const got = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/contacts/${id}`, headers: b.auth })).json();
    const byKey = Object.fromEntries(got.consent.map((c: { channel: string; purpose: string; status: string }) => [`${c.channel}/${c.purpose}`, c.status]));
    expect(byKey).toEqual({ "whatsapp/marketing": "revoked", "email/marketing": "granted" });

    // History is append-only for the app role.
    const events = await h.owner.query("SELECT count(*)::int AS n FROM consent_events WHERE contact_id = $1", [id]);
    expect(events.rows[0].n).toBe(3);
    await expect(h.deps.db.brand(b.brandId, (tx) => tx.query("DELETE FROM consent_events WHERE contact_id = $1", [id]))).rejects.toThrow();
    await expect(h.deps.db.brand(b.brandId, (tx) => tx.query("UPDATE consent_events SET status = 'granted' WHERE contact_id = $1", [id]))).rejects.toThrow();
  });

  it("global opt-out revokes marketing on every channel and is audited", async () => {
    const b = await whatsappBrand(h, "acme");
    const id = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: "+919800000001" } })).json().id;
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts/${id}/opt-out`, headers: b.auth, payload: { reason: "asked on call", requested_via: "phone_call" } });
    expect(res.json()).toEqual({ opted_out: true });
    const got = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/contacts/${id}`, headers: b.auth })).json();
    expect(got.opted_out_at).not.toBeNull();
    expect(got.consent).toHaveLength(5);
    expect(got.consent.every((c: { status: string }) => c.status === "revoked")).toBe(true);
    const audit = await h.owner.query("SELECT actor_kind, actor_id FROM audit_log WHERE action = 'consent.opt_out'");
    expect(audit.rows).toEqual([{ actor_kind: "user", actor_id: b.admin.id }]);
  });

  it("enforces permissions and brand isolation", async () => {
    const a = await whatsappBrand(h, "alpha");
    const b = await whatsappBrand(h, "beta");
    const id = (await h.app.inject({ method: "POST", url: `/v1/brands/${a.brandId}/contacts`, headers: a.auth, payload: { phone: "+919800000001" } })).json().id;
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/contacts/${id}`, headers: b.auth })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/contacts/${id}`, headers: b.auth })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/contacts` })).statusCode).toBe(401);

    const viewer = await createUser(h, "viewer@alpha.test");
    await addMember(h, viewer.id, a.brandId, "viewer");
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${a.brandId}/contacts/${id}/opt-out`, headers: bearer(viewer.token), payload: {} });
    expect(res.statusCode).toBe(403);
  });
});
