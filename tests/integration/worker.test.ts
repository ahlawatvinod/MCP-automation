import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expireStaleApprovals, makeProcessors, RetryLater } from "../../apps/worker/src/processors.ts";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";
import { resetDb, startHarness, type Harness } from "./harness.ts";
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
  h.queue.take();
  h.meta.calls = [];
});

describe("worker processors (driven without Redis)", () => {
  it("outbound respects the brand's configured rate and delivers within it", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.owner.query("UPDATE brands SET settings = settings || '{\"wa_messages_per_second\": 1}' WHERE id = $1", [b.brandId]);
    const c = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: "+919800000001" } })).json().id;
    const { rows } = await h.owner.query("INSERT INTO message_templates (brand_id, name, language, category, status) VALUES ($1,'t','en','UTILITY','APPROVED') RETURNING id", [b.brandId]);
    for (let i = 0; i < 2; i++) {
      await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/messages/send`, headers: b.auth, payload: { contact_id: c, kind: "template", purpose: "transactional", template_id: rows[0].id } });
    }
    const jobs = h.queue.take("outbound");
    const p = makeProcessors(h.deps, new BrandRateLimiter(new MemoryCounterStore(), 60_000));
    expect(await p.outbound({ name: "deliver", data: jobs[0]!.data })).toMatchObject({ status: "sent" });
    await expect(p.outbound({ name: "deliver", data: jobs[1]!.data })).rejects.toBeInstanceOf(RetryLater);
    expect(h.meta.calls.filter((x) => x.method === "sendWhatsApp")).toHaveLength(1);
  });

  it("the sweeper expires pending approvals past their deadline and audits it", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.owner.query(
      `INSERT INTO approval_requests (brand_id, category, action, title, payload, payload_hash, risk, required_approvals, requested_by_kind, requested_by_id, expires_at)
       VALUES ($1,'template_submission','template.submit','old','{}','x','medium',1,'user',$2, now() - interval '1 hour'),
              ($1,'template_submission','template.submit','fresh','{}','y','medium',1,'user',$2, now() + interval '1 hour')`,
      [b.brandId, b.admin.id],
    );
    expect(await expireStaleApprovals(h.deps)).toBe(1);
    const { rows } = await h.owner.query("SELECT title, status FROM approval_requests ORDER BY title");
    expect(rows).toEqual([{ title: "fresh", status: "pending" }, { title: "old", status: "expired" }]);
    const audit = await h.owner.query("SELECT 1 FROM audit_log WHERE action = 'approval.expired'");
    expect(audit.rowCount).toBe(1);
  });
});
