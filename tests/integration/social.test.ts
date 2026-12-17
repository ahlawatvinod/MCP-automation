import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processPublishJob } from "../../apps/api/src/services/social.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, decideApproval, seedChannel, setIntegration, setLiveMode, storeCred } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  h.meta.calls = [];
});

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const admin = await createUser(h, "admin@alpha.test");
  const marketer = await createUser(h, "m@alpha.test");
  const approver = await createUser(h, "a@alpha.test");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, marketer.id, brand, "marketer");
  await addMember(h, approver.id, brand, "approver");
  await storeCred(h, brand, admin.token, "meta_app", "EAAG-page-token-social");
  const page = await seedChannel(h, brand, "facebook_page", "PAGE1");
  const ig = await seedChannel(h, brand, "instagram_account", "IG1");
  return { brand, admin, marketer, approver, page, ig };
}

async function draftAndApprove(s: Awaited<ReturnType<typeof setup>>, payload: Record<string, unknown>) {
  const d = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts`, headers: bearer(s.marketer.token), payload });
  expect(d.statusCode).toBe(201);
  const id = d.json().id as string;
  const req = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts/${id}/request-publish`, headers: bearer(s.marketer.token) });
  expect(req.statusCode).toBe(202);
  const dec = await decideApproval(h, s.brand, req.json().approval_id, s.approver.token);
  expect(dec.statusCode).toBe(200);
  return { id, decision: dec.json() };
}

describe("social publishing", () => {
  it("refuses to request publishing while meta_graph is disabled", async () => {
    const s = await setup();
    const d = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts`, headers: bearer(s.marketer.token), payload: { channel_account_id: s.page, content: "Hello" } });
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts/${d.json().id}/request-publish`, headers: bearer(s.marketer.token) });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("policy.integration_disabled");
  });

  it("in sandbox an approved post is a recorded dry run, never published", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_graph", "sandbox");
    const { id, decision } = await draftAndApprove(s, { channel_account_id: s.page, content: "Sale starts Friday" });
    expect(decision.status).toBe("executed");
    expect(h.meta.calls.filter((c) => c.method.startsWith("publish"))).toHaveLength(0);
    const post = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/social/posts/${id}`, headers: bearer(s.marketer.token) });
    expect(post.json()).toMatchObject({ status: "approved", external_post_id: null, error: { dry_run: true } });
  });

  it("publishes to the page only when live, after approval, with the page token", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_graph", "live", "live_verified");
    await setLiveMode(h, true);
    const { id } = await draftAndApprove(s, { channel_account_id: s.page, content: "Now open" });
    const call = h.meta.calls.find((c) => c.method === "publishPagePost");
    expect(call?.args).toEqual([{ accessToken: "EAAG-page-token-social" }, "PAGE1", { message: "Now open" }]);
    const row = await h.owner.query("SELECT status, external_post_id FROM social_posts WHERE id = $1", [id]);
    expect(row.rows[0].status).toBe("published");
    expect(row.rows[0].external_post_id).toMatch(/^post/);
    expect(await auditActions(h, s.brand)).toEqual(expect.arrayContaining(["social.draft_created", "social.publish_requested", "social.published"]));
  });

  it("instagram needs an image; scheduled posts publish from the queue exactly once", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_graph", "live", "live_verified");
    await setLiveMode(h, true);
    const noImage = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts`, headers: bearer(s.marketer.token), payload: { channel_account_id: s.ig, content: "x" } });
    expect(noImage.statusCode).toBe(422);

    const when = new Date(h.clock.now.getTime() + 3600_000).toISOString();
    const { id, decision } = await draftAndApprove(s, { channel_account_id: s.ig, content: "Coming soon", media: [{ type: "image", url: "https://cdn.example.com/a.jpg" }], scheduled_at: when });
    expect(decision.execution.result).toMatchObject({ scheduled: true });
    expect(h.meta.calls.filter((c) => c.method.startsWith("publish"))).toHaveLength(0);
    const jobs = h.queue.take("publishing");
    expect(jobs).toHaveLength(1);
    const out = await processPublishJob(h.deps, jobs[0]!.data as { brandId: string; postId: string });
    expect(out).toMatchObject({ published: true });
    const again = await processPublishJob(h.deps, { brandId: s.brand, postId: id });
    expect(again).toMatchObject({ skipped: "published" });
    const ig = h.meta.calls.filter((c) => c.method === "publishInstagramImage");
    expect(ig).toHaveLength(1);
    expect(ig[0]!.args[2]).toEqual({ imageUrl: "https://cdn.example.com/a.jpg", caption: "Coming soon" });
  });

  it("a Meta failure leaves the post failed, not published", async () => {
    const s = await setup();
    await setIntegration(h, s.brand, "meta_graph", "live", "live_verified");
    await setLiveMode(h, true);
    h.meta.failNext = new Error("(#200) Permissions error");
    const d = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts`, headers: bearer(s.marketer.token), payload: { channel_account_id: s.page, content: "Oops" } });
    const req = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/social/posts/${d.json().id}/request-publish`, headers: bearer(s.marketer.token) });
    const dec = await decideApproval(h, s.brand, req.json().approval_id, s.approver.token);
    expect(dec.json().status).toBe("failed");
    const post = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/social/posts/${d.json().id}`, headers: bearer(s.marketer.token) });
    expect(post.json().status).toBe("failed");
  });
});
