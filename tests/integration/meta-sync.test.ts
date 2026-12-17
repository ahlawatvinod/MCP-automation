import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphApiError } from "../../apps/api/src/integrations/meta/gateway.ts";
import { storeCredential } from "../../apps/api/src/services/credentials.ts";
import { processWebhookEvent } from "../../apps/api/src/services/inbound.ts";
import { runScheduledMetaSync, scheduleDailyMetaSync } from "../../apps/api/src/services/meta-sync.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { postWebhook } from "./worker-a-fixtures.ts";

/**
 * Phase 16 Meta sync against the FakeMetaGateway: proves storage, events, alerts, approvals
 * and isolation. No real Graph call is made; nothing here verifies Meta itself.
 */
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
  h.meta.adInsights = [];
  h.meta.insightPoints = [];
  // 11:30 in Asia/Kolkata (the default brand timezone) on 2026-12-17.
  h.clock.now = new Date("2026-12-17T06:00:00Z");
});

const READ_ONLY = new Set(["inspectToken", "getAssetInfo", "getAdInsightsDaily", "getPageInsights", "getInstagramInsights", "whoAmI"]);
const writes = () => h.meta.calls.filter((c) => !READ_ONLY.has(c.method));

/** Brand with every Meta asset kind connected, integrations in sandbox and default tokens stored. */
async function metaBrand(slug: string, opts: { state?: "disabled" | "sandbox" } = {}) {
  const brandId = await createBrand(h, slug);
  await h.owner.query("UPDATE integrations SET activation_state = $2, status = 'configured' WHERE brand_id = $1 AND provider <> 'anthropic'", [brandId, opts.state ?? "sandbox"]);
  await h.deps.db.brand(brandId, async (tx) => {
    for (const provider of ["meta_marketing", "meta_app", "whatsapp"] as const) {
      await storeCredential(tx, h.deps, brandId, { provider, label: "default", secret: `EAAG-${provider}-${slug}-token`, environment: "sandbox", actorId: null });
    }
  });
  const ids: Record<string, string> = {};
  for (const [kind, ext] of [["ad_account", `act-${slug}`], ["facebook_page", `page-${slug}`], ["instagram_account", `ig-${slug}`], ["whatsapp_phone", `pn-${slug}`]] as const) {
    const r = await h.owner.query<{ id: string }>("INSERT INTO channel_accounts (brand_id, kind, external_id) VALUES ($1,$2,$3) RETURNING id", [brandId, kind, ext]);
    ids[kind] = r.rows[0]!.id;
  }
  const admin = await createUser(h, `admin@${slug}.test`);
  await addMember(h, admin.id, brandId, "brand_admin");
  return { brandId, ids, admin, auth: bearer(admin.token), page: `page-${slug}`, ig: `ig-${slug}`, act: `act-${slug}` };
}

async function sync(auth: Record<string, string>, brandId: string, body: Record<string, unknown>) {
  const res = await h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/meta/sync`, headers: auth, payload: body });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().results as { kind: string; ok: boolean; skipped: string | null; counts: Record<string, number>; errors: { code: string }[] }[];
}

const events = async (brandId: string, name: string) =>
  (await h.owner.query<{ payload: Record<string, unknown> }>("SELECT payload FROM engine_events WHERE brand_id = $1 AND name = $2 ORDER BY id", [brandId, name])).rows.map((r) => r.payload);

describe("ad spend sync", () => {
  it("stores daily insights, mirrors Mikxx campaigns into ad_spend_daily, emits ad.spend_updated and alerts on a cap breach", async () => {
    const b = await metaBrand("spend");
    await h.owner.query("UPDATE ad_budgets SET currency = 'INR', daily_cap_minor = 100000, monthly_cap_minor = 300000 WHERE brand_id = $1", [b.brandId]);
    const camp = await h.owner.query<{ id: string }>(
      "INSERT INTO ad_campaigns (brand_id, ad_account_id, name, objective, daily_budget_minor, status, external_campaign_id, created_by) VALUES ($1,$2,'Mine','OUTCOME_LEADS',50000,'active','cmp-1','user:x') RETURNING id",
      [b.brandId, b.ids.ad_account],
    );
    h.meta.adInsights = [
      { campaignId: "cmp-1", campaignName: "Mine", day: "2026-12-16", currency: "INR", spendMinor: 150000, impressions: 1000, clicks: 40, leads: 3 },
      { campaignId: "cmp-x", campaignName: "Made in Ads Manager", day: "2026-12-17", currency: "INR", spendMinor: 30000, impressions: 200, clicks: 5, leads: 0 },
    ];
    const [r] = await sync(b.auth, b.brandId, { kinds: ["ad_spend"] });
    expect(r).toMatchObject({ kind: "ad_spend", ok: true, skipped: null, counts: { accounts: 1, rows: 2, mapped_campaigns: 1, alerts: 1 } });

    const call = h.meta.calls.find((c) => c.method === "getAdInsightsDaily")!;
    expect(call.args.slice(1)).toEqual([b.act, "2026-12-14", "2026-12-17"]);
    expect((call.args[0] as { accessToken: string }).accessToken).toBe("EAAG-meta_marketing-spend-token");

    const rows = (await h.owner.query("SELECT external_campaign_id, to_char(day,'YYYY-MM-DD') AS day, spend_minor, leads FROM ad_insights_daily WHERE brand_id = $1 ORDER BY day", [b.brandId])).rows;
    expect(rows).toEqual([
      { external_campaign_id: "cmp-1", day: "2026-12-16", spend_minor: 150000, leads: 3 },
      { external_campaign_id: "cmp-x", day: "2026-12-17", spend_minor: 30000, leads: 0 },
    ]);
    const mirrored = (await h.owner.query("SELECT ad_campaign_id, spend_minor FROM ad_spend_daily WHERE brand_id = $1", [b.brandId])).rows;
    expect(mirrored).toEqual([{ ad_campaign_id: camp.rows[0]!.id, spend_minor: 150000 }]);

    // The existing budget endpoint now sees real spend for Mikxx-created campaigns.
    const budget = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ads/budget`, headers: b.auth });
    expect(budget.json().month_spent_minor).toBe(150000);

    const [ev] = await events(b.brandId, "ad.spend_updated");
    expect(ev).toMatchObject({ day: "2026-12-17", currency: "INR", spent_day_minor: 30000, month_spent_minor: 180000, daily_cap_minor: 100000, monthly_cap_minor: 300000, daily_cap_exceeded: true, monthly_cap_exceeded: false });
    const esc = (await h.owner.query("SELECT reason, priority, details FROM escalations WHERE brand_id = $1", [b.brandId])).rows;
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ reason: "ad_spend_cap_exceeded", priority: "urgent", details: { external_ref: "ad_cap:daily:2026-12-16" } });

    // Re-sync: same rows updated in place, no second alert for the same day, campaigns untouched.
    h.meta.adInsights[1]!.spendMinor = 35000;
    await sync(b.auth, b.brandId, { kinds: ["ad_spend"] });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM ad_insights_daily WHERE brand_id = $1", [b.brandId])).rows[0].n).toBe(2);
    expect((await h.owner.query("SELECT spend_minor FROM ad_insights_daily WHERE external_campaign_id = 'cmp-x'")).rows[0].spend_minor).toBe(35000);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM escalations WHERE brand_id = $1", [b.brandId])).rows[0].n).toBe(1);
    expect((await h.owner.query("SELECT status FROM ad_campaigns WHERE id = $1", [camp.rows[0]!.id])).rows[0].status).toBe("active");
    expect(writes()).toEqual([]);

    const ins = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ads/insights?from=2026-12-01&to=2026-12-17`, headers: b.auth });
    expect(ins.statusCode).toBe(200);
    expect(ins.json().campaigns).toHaveLength(2);
    expect(ins.json().campaigns.find((c: { external_campaign_id: string }) => c.external_campaign_id === "cmp-1").ad_campaign_id).toBe(camp.rows[0]!.id);
    expect(ins.json().totals).toEqual([{ currency: "INR", spend_minor: 185000, impressions: 1200, clicks: 45, leads: 3 }]);
  });

  it("opens one monthly alert when month-to-date spend passes the monthly cap", async () => {
    const b = await metaBrand("monthly");
    await h.owner.query("UPDATE ad_budgets SET daily_cap_minor = 100000, monthly_cap_minor = 150000 WHERE brand_id = $1", [b.brandId]);
    h.meta.adInsights = ["2026-12-15", "2026-12-16", "2026-12-17"].map((day) => ({ campaignId: "c", campaignName: "C", day, currency: "INR", spendMinor: 60000, impressions: 1, clicks: 0, leads: 0 }));
    await sync(b.auth, b.brandId, { kinds: ["ad_spend"] });
    const [ev] = await events(b.brandId, "ad.spend_updated");
    expect(ev).toMatchObject({ month_spent_minor: 180000, monthly_cap_exceeded: true, daily_cap_exceeded: false });
    const refs = (await h.owner.query("SELECT details->>'external_ref' AS ref FROM escalations WHERE brand_id = $1", [b.brandId])).rows.map((r) => r.ref);
    expect(refs).toEqual(["ad_cap:monthly:2026-12"]);
  });

  it("skips (not fails) a brand whose Meta Marketing integration is disabled, without calling Meta", async () => {
    const b = await metaBrand("off", { state: "disabled" });
    const [r] = await sync(b.auth, b.brandId, { kinds: ["ad_spend"] });
    expect(r).toMatchObject({ ok: true, skipped: "integration_disabled" });
    expect(h.meta.calls).toEqual([]);
    const run = (await h.owner.query("SELECT ok, skipped, finished_at FROM meta_sync_runs WHERE brand_id = $1", [b.brandId])).rows[0];
    expect(run).toMatchObject({ ok: true, skipped: "integration_disabled" });
    expect(run.finished_at).not.toBeNull();
  });

  it("records a Graph failure on the run and the channel without leaking the token", async () => {
    const b = await metaBrand("fail");
    h.meta.failNext = new GraphApiError("Graph GET act/insights failed (401, code 190): token EAAG-meta_marketing-fail-token expired", 401, 190, null, null, false, "auth");
    const [r] = await sync(b.auth, b.brandId, { kinds: ["ad_spend"] });
    expect(r).toMatchObject({ ok: false, errors: [{ code: "graph_auth_190" }] });
    const meta = (await h.owner.query("SELECT metadata FROM channel_accounts WHERE id = $1", [b.ids.ad_account])).rows[0].metadata;
    expect(meta.last_error.code).toBe("graph_auth_190");
    expect(JSON.stringify(meta)).not.toContain("EAAG-meta_marketing-fail-token");
    const run = (await h.owner.query("SELECT ok, error FROM meta_sync_runs WHERE brand_id = $1", [b.brandId])).rows[0];
    expect(run.ok).toBe(false);
    expect(JSON.stringify(run.error)).not.toContain("EAAG-");
  });

  it("is a people-only action that needs integrations.manage", async () => {
    const b = await metaBrand("perm");
    const viewer = await createUser(h, "viewer@perm.test");
    await addMember(h, viewer.id, b.brandId, "viewer");
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/meta/sync`, headers: bearer(viewer.token), payload: { kinds: ["health"] } });
    expect(res.statusCode).toBe(403);
  });
});

describe("health sync", () => {
  it("writes snapshots, metadata.last_sync / last_error and the missing permissions per asset", async () => {
    const b = await metaBrand("health");
    const orig = h.meta.getAssetInfo.bind(h.meta);
    h.meta.getAssetInfo = (c, kind, id) => {
      if (kind === "whatsapp_phone") {
        h.meta.calls.push({ method: "getAssetInfo", args: [c, kind, id] });
        return Promise.reject(new GraphApiError("Graph GET pn failed (403, code 200): Permissions error", 403, 200, null, null, false, "permission"));
      }
      if (kind === "ad_account") {
        h.meta.calls.push({ method: "getAssetInfo", args: [c, kind, id] });
        return Promise.resolve({ id, name: "Main ads", health: "restricted", fields: { account_status: 3, currency: "INR" } });
      }
      return orig(c, kind, id);
    };
    try {
      const [r] = await sync(b.auth, b.brandId, { kinds: ["health"] });
      expect(r).toMatchObject({ kind: "health", ok: false, counts: { channels: 4, ok: 2, restricted: 1, unknown: 1, failed: 1, missing_permissions: 1 } });
    } finally {
      h.meta.getAssetInfo = orig;
    }
    // One permissions check per distinct token (three providers).
    expect(h.meta.calls.filter((c) => c.method === "inspectToken")).toHaveLength(3);
    expect(writes()).toEqual([]);

    const meta = async (id: string) => (await h.owner.query("SELECT metadata FROM channel_accounts WHERE id = $1", [id])).rows[0].metadata;
    const ad = await meta(b.ids.ad_account!);
    expect(ad.last_sync).toMatchObject({ health: "restricted", fields: { account_status: 3, currency: "INR" }, missing_permissions: [] });
    expect(ad.last_error).toBeNull();
    const pn = await meta(b.ids.whatsapp_phone!);
    expect(pn.last_error).toMatchObject({ code: "graph_permission_200" });
    expect(pn.last_sync.health).toBe("unknown");
    const ig = await meta(b.ids.instagram_account!);
    expect(ig.last_sync.missing_permissions).toEqual(["instagram_manage_comments"]);

    const snaps = (await h.owner.query("SELECT channel_account_id, health, permissions FROM channel_health WHERE brand_id = $1", [b.brandId])).rows;
    expect(snaps).toHaveLength(4);
    expect(snaps.find((s) => s.channel_account_id === b.ids.instagram_account).permissions).toMatchObject({ missing: ["instagram_manage_comments"], valid: true });

    const failed = await events(b.brandId, "integration.test_failed");
    expect(failed.map((e) => e.error).sort()).toEqual(["graph_permission_200", "missing_permissions"]);

    const res = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/meta/health`, headers: b.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(4);
    expect(res.json().runs[0]).toMatchObject({ kind: "health", ok: false });
    expect(res.body).not.toContain("EAAG-");

    // A second failing check does not alert again.
    await sync(b.auth, b.brandId, { kinds: ["health"] });
    expect((await events(b.brandId, "integration.test_failed")).length).toBe(2);
  });
});

describe("insights sync", () => {
  it("stores Page and Instagram daily values for the last three days", async () => {
    const b = await metaBrand("insights");
    h.meta.insightPoints = [
      { metric: "reach", day: "2026-12-15", value: 120 },
      { metric: "reach", day: "2026-12-16", value: 80.5 },
    ];
    const [r] = await sync(b.auth, b.brandId, { kinds: ["insights"] });
    expect(r).toMatchObject({ ok: true, counts: { channels: 2, points: 4 } });
    const page = h.meta.calls.find((c) => c.method === "getPageInsights")!;
    expect(page.args.slice(1)).toEqual([b.page, ["page_post_engagements", "page_daily_follows_unique", "page_media_view"], "2026-12-14", "2026-12-17"]);
    const ig = h.meta.calls.find((c) => c.method === "getInstagramInsights")!;
    expect(ig.args.slice(1)).toEqual([b.ig, ["reach", "follower_count"], "2026-12-14", "2026-12-17"]);
    const res = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/meta/insights?from=2026-12-01`, headers: b.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(4);
    expect(res.json().items[0]).toMatchObject({ metric: "reach", day: "2026-12-15", value: 120 });
    // Idempotent per (channel, metric, day).
    await sync(b.auth, b.brandId, { kinds: ["insights"] });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM social_insights_daily")).rows[0].n).toBe(4);
  });
});

describe("daily schedule", () => {
  it("queues once after 02:30 brand time and runs each kind once per local day", async () => {
    const b = await metaBrand("sched");
    h.clock.now = new Date("2026-12-16T20:30:00Z"); // 02:00 on 2026-12-17 in Kolkata
    expect(await scheduleDailyMetaSync(h.deps)).toBe(0);
    h.clock.now = new Date("2026-12-16T21:15:00Z"); // 02:45
    expect(await scheduleDailyMetaSync(h.deps)).toBe(1);
    const [job] = h.queue.take("meta");
    expect(job).toMatchObject({ queue: "meta", name: "daily", data: { brandId: b.brandId, day: "2026-12-17" } });

    const first = await runScheduledMetaSync(h.deps, b.brandId, "2026-12-17");
    expect(first.map((r) => r.kind)).toEqual(["ad_spend", "health", "insights"]);
    const n = h.meta.calls.length;
    const again = await runScheduledMetaSync(h.deps, b.brandId, "2026-12-17");
    expect(again.every((r) => r.skipped === "already_ran")).toBe(true);
    expect(h.meta.calls.length).toBe(n);
    expect(await scheduleDailyMetaSync(h.deps)).toBe(0);
    expect(writes()).toEqual([]);
  });
});

// Comments ----------------------------------------------------------------------------------------
const pageComment = (pageId: string, commentId: string, opts: { verb?: string; from?: string; message?: string } = {}) => ({
  object: "page",
  entry: [
    {
      id: pageId,
      time: 1765950000,
      changes: [
        {
          field: "feed",
          value: {
            item: "comment",
            verb: opts.verb ?? "add",
            comment_id: commentId,
            post_id: `${pageId}_post1`,
            parent_id: `${pageId}_post1`,
            from: { id: opts.from ?? "user-77", name: "Asha" },
            message: opts.message ?? "Is this available in blue?",
            created_time: 1765950000,
          },
        },
      ],
    },
  ],
});
const igComment = (igId: string, commentId: string, text: string) => ({
  object: "instagram",
  entry: [{ id: igId, time: 1765950100, changes: [{ field: "comments", value: { id: commentId, text, from: { id: "igsid-1", username: "asha.k" }, media: { id: "media-9", media_product_type: "FEED" } } }] }],
});

async function deliver(body: unknown) {
  const res = await postWebhook(h, body);
  expect(res.statusCode, res.body).toBe(200);
  const out = [];
  for (const j of h.queue.take("webhooks")) out.push(await processWebhookEvent(h.deps, Number(j.data.eventId)));
  return { res: res.json(), out };
}

describe("comment webhooks", () => {
  it("stores a Page comment once, emits comment.received once, and follows edits and removals", async () => {
    const b = await metaBrand("cmt");
    const first = await deliver(pageComment(b.page, "c-1"));
    expect(first.out).toEqual([{ eventId: expect.any(Number), handled: "comment_received" }]);
    const again = await deliver(pageComment(b.page, "c-1"));
    expect(again.res).toMatchObject({ duplicates: 1, queued: 0 });

    const rows = (await h.owner.query("SELECT * FROM social_comments WHERE brand_id = $1", [b.brandId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ platform: "facebook", channel_account_id: b.ids.facebook_page, external_comment_id: "c-1", external_post_id: `${b.page}_post1`, parent_comment_id: null, author_name: "Asha", text: "Is this available in blue?", status: "new" });
    const evs = await events(b.brandId, "comment.received");
    expect(evs).toEqual([{ comment_id: rows[0].id, external_comment_id: "c-1", post_id: `${b.page}_post1`, platform: "facebook", channel_id: b.ids.facebook_page, parent_comment_id: null, text: "Is this available in blue?" }]);

    const edited = await deliver(pageComment(b.page, "c-1", { verb: "edited", message: "Is this available in red?" }));
    expect(edited.out[0]).toMatchObject({ handled: "comment_edited" });
    expect((await h.owner.query("SELECT text, edited_at FROM social_comments WHERE external_comment_id = 'c-1'")).rows[0]).toMatchObject({ text: "Is this available in red?", edited_at: expect.any(Date) });
    expect(await events(b.brandId, "comment.received")).toHaveLength(1);

    const removed = await deliver(pageComment(b.page, "c-1", { verb: "remove" }));
    expect(removed.out[0]).toMatchObject({ handled: "comment_removed" });
    expect((await h.owner.query("SELECT text, removed_at FROM social_comments WHERE external_comment_id = 'c-1'")).rows[0]).toMatchObject({ text: null, removed_at: expect.any(Date) });
    expect(writes()).toEqual([]);
  });

  it("ignores the Page's own comments and truncates long text", async () => {
    const b = await metaBrand("own");
    const own = await deliver(pageComment(b.page, "c-own", { from: b.page }));
    expect(own.res).toMatchObject({ received: 1, queued: 0 });
    await deliver(pageComment(b.page, "c-long", { message: "x".repeat(5000) }));
    const rows = (await h.owner.query("SELECT external_comment_id, char_length(text) AS n FROM social_comments")).rows;
    expect(rows).toEqual([{ external_comment_id: "c-long", n: 2000 }]);
  });

  it("stores an Instagram comment through the IG account's brand", async () => {
    const b = await metaBrand("igc");
    const r = await deliver(igComment(b.ig, "17890001", "Price?"));
    expect(r.out[0]).toMatchObject({ handled: "comment_received" });
    const row = (await h.owner.query("SELECT platform, channel_account_id, external_post_id, author_name FROM social_comments")).rows[0];
    expect(row).toEqual({ platform: "instagram", channel_account_id: b.ids.instagram_account, external_post_id: "media-9", author_name: "asha.k" });
    expect((await events(b.brandId, "comment.received"))[0]).toMatchObject({ platform: "instagram", post_id: "media-9", text: "Price?" });
  });

  it("stores comments for unknown Pages without processing them", async () => {
    await metaBrand("known");
    const r = await deliver(pageComment("page-nobody", "c-9"));
    expect(r.res).toMatchObject({ received: 1, queued: 0 });
    expect((await h.owner.query("SELECT error FROM webhook_events WHERE event_key LIKE 'comment:facebook:c-9:%'")).rows[0].error).toBe("unknown_channel");
    expect((await h.owner.query("SELECT count(*)::int AS n FROM social_comments")).rows[0].n).toBe(0);
  });

  it("keeps comments and insights inside their brand", async () => {
    const a = await metaBrand("brand-a");
    const bb = await metaBrand("brand-b");
    await deliver(pageComment(a.page, "c-a"));
    h.meta.insightPoints = [{ metric: "reach", day: "2026-12-16", value: 5 }];
    await sync(a.auth, a.brandId, { kinds: ["insights"] });

    const cross = await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/social/comments`, headers: bb.auth });
    expect(cross.statusCode).toBe(403);
    const own = await h.app.inject({ method: "GET", url: `/v1/brands/${bb.brandId}/social/comments`, headers: bb.auth });
    expect(own.json().items).toEqual([]);
    const ownIns = await h.app.inject({ method: "GET", url: `/v1/brands/${bb.brandId}/meta/insights?from=2026-12-01`, headers: bb.auth });
    expect(ownIns.json().items).toEqual([]);
    // RLS, not just the WHERE clause: brand B's context sees none of brand A's rows.
    const seen = await h.deps.db.brand(bb.brandId, async (tx) => ({
      comments: (await tx.query("SELECT count(*)::int AS n FROM social_comments")).rows[0].n,
      insights: (await tx.query("SELECT count(*)::int AS n FROM social_insights_daily")).rows[0].n,
      runs: (await tx.query("SELECT count(*)::int AS n FROM meta_sync_runs")).rows[0].n,
    }));
    expect(seen).toEqual({ comments: 0, insights: 0, runs: 0 });

    const list = await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/social/comments?status=new`, headers: a.auth });
    expect(list.json().items).toHaveLength(1);
    const id = list.json().items[0].id;
    const patch = await h.app.inject({ method: "PATCH", url: `/v1/brands/${a.brandId}/social/comments/${id}`, headers: a.auth, payload: { status: "seen" } });
    expect(patch.json()).toEqual({ id, status: "seen" });
    const crossPatch = await h.app.inject({ method: "PATCH", url: `/v1/brands/${bb.brandId}/social/comments/${id}`, headers: bb.auth, payload: { status: "hidden" } });
    expect(crossPatch.statusCode).toBe(404);
    expect((await h.owner.query("SELECT action FROM audit_log WHERE target_id = $1", [id])).rows.map((r) => r.action)).toEqual(["social.comment_status"]);
    expect(writes()).toEqual([]);
  });
});

describe("webhook subscription (approval-gated)", () => {
  it("files an approval; only the executor subscribes the Page, exactly once", async () => {
    const b = await metaBrand("sub");
    const approver = await createUser(h, "approver@sub.test");
    await addMember(h, approver.id, b.brandId, "approver");

    const ig = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/meta/webhook-subscriptions`, headers: b.auth, payload: { channel_id: b.ids.instagram_account } });
    expect(ig.statusCode).toBe(422);

    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/meta/webhook-subscriptions`, headers: b.auth, payload: { channel_id: b.ids.facebook_page, fields: ["feed"] } });
    expect(res.statusCode).toBe(202);
    const approvalId = res.json().approval_id;
    expect(h.meta.calls.filter((c) => c.method === "subscribePageWebhooks")).toHaveLength(0);

    const dup = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/meta/webhook-subscriptions`, headers: b.auth, payload: { channel_id: b.ids.facebook_page } });
    expect(dup.statusCode).toBe(409);

    const pending = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/meta/webhook-subscriptions`, headers: b.auth });
    expect(pending.json().items.find((i: { channel_id: string }) => i.channel_id === b.ids.facebook_page)).toMatchObject({ subscribed: false, pending_approval_id: approvalId });

    // The requester cannot approve their own request.
    const self = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approvalId}/decision`, headers: b.auth, payload: { decision: "approve" } });
    expect(self.statusCode).toBe(403);

    const ok = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approvalId}/decision`, headers: bearer(approver.token), payload: { decision: "approve" } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: "executed", executed: true });
    const subs = h.meta.calls.filter((c) => c.method === "subscribePageWebhooks");
    expect(subs).toHaveLength(1);
    expect(subs[0]!.args).toEqual([{ accessToken: "EAAG-meta_app-sub-token" }, b.page, ["feed"]]);

    const after = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/meta/webhook-subscriptions`, headers: b.auth });
    expect(after.json().items.find((i: { channel_id: string }) => i.channel_id === b.ids.facebook_page)).toMatchObject({ subscribed: true, fields: ["feed"], pending_approval_id: null });
    expect((await h.owner.query("SELECT action FROM audit_log WHERE action = 'meta.webhooks_subscribed'")).rowCount).toBe(1);
  });
});

describe("setup wizard item meta-sync", () => {
  it("shows runs and per-asset health, and syncs from the wizard", async () => {
    const b = await metaBrand("wiz");
    const before = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/setup`, headers: b.auth });
    expect(before.statusCode).toBe(200);
    const item = (r: typeof before) => (r.json().items as { id: string; status: Record<string, unknown> }[]).find((i) => i.id === "meta-sync")!;
    expect(item(before).status).toMatchObject({ state: "in_progress", summary: "Not synced yet" });

    const run = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/setup/meta-sync/refresh`, headers: b.auth, payload: {} });
    expect(run.statusCode, run.body).toBe(200);
    expect(run.json()).toMatchObject({ ok: true, state: "connected" });

    const after = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/setup`, headers: b.auth });
    const s = item(after).status as { state: string; entries: unknown[]; permissions: { missing: string[] } };
    expect(s.state).toBe("connected");
    expect(s.entries).toHaveLength(4);
    expect(s.permissions.missing).toEqual(["instagram_manage_comments"]);
    expect(after.body).not.toContain("EAAG-");
    expect(writes()).toEqual([]);
  });
});
