import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MetaGateway } from "../../apps/api/src/deps.ts";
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
  h.meta.calls = [];
});

const BODY = { name: "order_shipped", language: "en", category: "UTILITY", components: [{ type: "BODY", text: "Your order {{1}} has shipped." }] };

describe("templates", () => {
  it("creates a DRAFT locally and only reaches Meta after a human approves the submission", async () => {
    const b = await whatsappBrand(h, "acme");
    const created = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates`, headers: b.auth, payload: BODY });
    expect(created.statusCode).toBe(201);
    expect(created.json().status).toBe("DRAFT");
    const id = created.json().id;
    expect(h.meta.calls).toHaveLength(0);

    // A marketer requests; the requester can never approve their own request.
    const marketer = await createUser(h, "mk@acme.test");
    await addMember(h, marketer.id, b.brandId, "marketer");
    const sub = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates/${id}/submit`, headers: bearer(marketer.token), payload: {} });
    expect(sub.statusCode).toBe(202);
    const approval = sub.json().approval;
    expect(approval).toMatchObject({ action: "template.submit", status: "pending" });
    expect(h.meta.calls).toHaveLength(0);

    const dupe = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates/${id}/submit`, headers: bearer(marketer.token), payload: {} });
    expect(dupe.statusCode).toBe(409);
    const self = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approval.id}/decision`, headers: bearer(marketer.token), payload: { decision: "approve" } });
    expect(self.statusCode).toBe(403);

    const ok = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approval.id}/decision`, headers: b.auth, payload: { decision: "approve" } });
    expect(ok.statusCode).toBe(200);
    const call = h.meta.calls.find((c) => c.method === "submitTemplate")!;
    expect(call.args[1]).toBe(b.wabaId);
    expect(call.args[2]).toMatchObject({ name: "order_shipped", category: "UTILITY" });
    const row = await h.owner.query("SELECT status, meta_template_id FROM message_templates WHERE id = $1", [id]);
    expect(row.rows[0]).toMatchObject({ status: "PENDING" });
    expect(row.rows[0].meta_template_id).toBeTruthy();
  });

  it("sync pulls statuses from Meta and upserts templates", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates`, headers: b.auth, payload: BODY });
    (h.meta as { listTemplates: MetaGateway["listTemplates"] }).listTemplates = async (...a) => {
      h.meta.calls.push({ method: "listTemplates", args: a });
      return [
        { id: "111", name: "order_shipped", language: "en", category: "UTILITY", status: "APPROVED", components: BODY.components },
        { id: "222", name: "diwali_sale", language: "hi", category: "MARKETING", status: "REJECTED", components: [] },
      ];
    };
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates/sync`, headers: b.auth });
    expect(res.json()).toEqual({ synced: 2, created: 1, updated: 1 });
    const list = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/templates?status=APPROVED`, headers: b.auth })).json();
    expect(list.items.map((t: { name: string }) => t.name)).toEqual(["order_shipped"]);
  });

  it("validates template names and refuses a duplicate", async () => {
    const b = await whatsappBrand(h, "acme");
    const bad = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates`, headers: b.auth, payload: { ...BODY, name: "Order Shipped!" } });
    expect(bad.statusCode).toBe(400);
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates`, headers: b.auth, payload: BODY });
    const dup = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates`, headers: b.auth, payload: BODY });
    expect(dup.statusCode).toBe(409);
  });
});
