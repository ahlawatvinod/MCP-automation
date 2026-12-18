import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { createBrandB, seedContact, seedMarketingSends } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => resetDb(h.owner));

async function setup() {
  const a = await createBrandB(h, "alpha");
  const b = await createBrandB(h, "beta");
  const admin = await createUser(h, "admin@alpha.test");
  const viewer = await createUser(h, "v@alpha.test");
  const root = await createUser(h, "root@mikxx.test", { superadmin: true });
  await addMember(h, admin.id, a, "brand_admin");
  await addMember(h, viewer.id, a, "viewer");
  return { a, b, admin, viewer, root };
}

describe("audit, analytics, admin overview", () => {
  it("lists only this brand's audit rows, with exact and prefix filters", async () => {
    const s = await setup();
    // Generate audit rows in both brands through real routes.
    const lead = await h.app.inject({ method: "POST", url: `/v1/brands/${s.a}/leads`, headers: bearer(s.admin.token), payload: { source: "manual", contact: { phone: "+919800000001" } } });
    expect(lead.statusCode).toBe(201);
    await h.app.inject({ method: "POST", url: `/v1/brands/${s.b}/leads`, headers: bearer(s.root.token), payload: { source: "manual", contact: { phone: "+919800000009" } } });

    const all = await h.app.inject({ method: "GET", url: `/v1/brands/${s.a}/audit`, headers: bearer(s.admin.token) });
    expect(all.statusCode).toBe(200);
    expect(all.json().items.length).toBeGreaterThan(0);
    expect(all.json().items.every((r: { target_id: string }) => r.target_id !== null)).toBe(true);
    const ids = new Set(all.json().items.map((r: { target_id: string }) => r.target_id));
    const bRows = await h.owner.query("SELECT target_id FROM audit_log WHERE brand_id = $1", [s.b]);
    expect(bRows.rows.some((r) => ids.has(r.target_id))).toBe(false);

    const exact = await h.app.inject({ method: "GET", url: `/v1/brands/${s.a}/audit?action=lead.captured`, headers: bearer(s.admin.token) });
    expect(exact.json().items.map((r: { action: string }) => r.action)).toEqual(["lead.captured"]);
    const prefix = await h.app.inject({ method: "GET", url: `/v1/brands/${s.a}/audit?action=lead.*&limit=1`, headers: bearer(s.admin.token) });
    expect(prefix.json().items).toHaveLength(1);
    expect(prefix.json().next_before_id).toBeTruthy();
    // Viewers have no audit.read.
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${s.a}/audit`, headers: bearer(s.viewer.token) })).statusCode).toBe(403);
  });

  it("summarises the brand without leaking other brands' numbers", async () => {
    const s = await setup();
    const c = await seedContact(h, s.a, { phone: "+919800000001", consent: "granted" });
    await seedContact(h, s.a, { phone: "+919800000002", optedOut: true });
    await seedMarketingSends(h, s.a, c, 2);
    const cb = await seedContact(h, s.b, { phone: "+919800000003", consent: "granted" });
    await seedMarketingSends(h, s.b, cb, 5);
    const r = await h.app.inject({ method: "GET", url: `/v1/brands/${s.a}/analytics/summary`, headers: bearer(s.viewer.token) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      messages: { outbound_by_status: { sent: 2 } },
      consent: { whatsapp_marketing: { granted: 1 }, contacts: 2, opted_out: 1 },
      ads: { spend_minor: 0 },
      approvals_pending: 0,
    });
  });

  it("admin overview is superadmin-only and shows every brand and the integration matrix", async () => {
    const s = await setup();
    expect((await h.app.inject({ method: "GET", url: "/v1/admin/overview", headers: bearer(s.admin.token) })).statusCode).toBe(403);
    const r = await h.app.inject({ method: "GET", url: "/v1/admin/overview", headers: bearer(s.root.token) });
    expect(r.statusCode).toBe(200);
    expect(r.json().brands.map((b: { slug: string }) => b.slug)).toEqual(["alpha", "beta"]);
    expect(Object.keys(r.json().integration_matrix[s.a]).sort()).toEqual(["anthropic", "custom_webhook", "gmail", "google_analytics", "google_calendar", "google_drive", "google_sheets", "hostinger_email", "linkedin", "meta_graph", "meta_marketing", "razorpay", "sms", "smtp", "stripe", "telegram", "website_api", "whatsapp"]);
    expect(r.json().platform).toMatchObject({ live_mode: false, outbound_paused: false });
  });
});
