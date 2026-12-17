import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, notFound, policyDenied } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { registerExecutor, requestApproval, type NewApproval } from "../services/approvals.ts";
import { channelCredentials, getIntegration, type ChannelRow } from "../services/credentials.ts";
import { addDays, CHANNEL_SPEC, localParts, SYNC_KINDS, syncMeta, type SyncKind } from "../services/meta-sync.ts";
import { maskId, registerSetupItem, type SetupActionResult, type SetupItem, type SetupState } from "../services/setup.ts";

/**
 * Phase 16: read-only Meta sync (ad spend, health, insights), received comments, and the
 * approval-gated Page webhook subscription. The only Meta write here is
 * POST /{page}/subscribed_apps, and only from the executor of an approved request.
 */
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const SyncBody = z
  .object({
    kinds: z.array(z.enum(["ad_spend", "health", "insights"])).min(1).default(["ad_spend", "health", "insights"]),
    since: Day.optional(),
    until: Day.optional(),
  })
  .refine((b) => !b.since || !b.until || b.since <= b.until, { message: "since must not be after until" });
const Range = z.object({ from: Day.optional(), to: Day.optional(), channel_id: z.string().uuid().optional() });
const CommentQuery = Paging.extend({
  status: z.enum(["new", "seen", "replied", "hidden"]).optional(),
  platform: z.enum(["facebook", "instagram"]).optional(),
  channel_id: z.string().uuid().optional(),
});
// Local status only: hiding or replying on Meta would be public-facing and is not done here.
const CommentPatch = z.object({ status: z.enum(["new", "seen", "replied", "hidden"]) }).strict();
export const WEBHOOK_FIELDS = ["feed", "leadgen"] as const;
const SubscribeBody = z.object({
  channel_id: z.string().uuid(),
  fields: z.array(z.enum(WEBHOOK_FIELDS)).min(1).default(["feed"]),
  justification: z.string().max(2000).optional(),
});

const MAX_RANGE_DAYS = 93;
function range(q: z.infer<typeof Range>, today: string, defaultDays: number): { from: string; to: string } {
  const to = q.to ?? today;
  const from = q.from ?? addDays(to, -defaultDays);
  if (from > to) throw badRequest("from must not be after to");
  if (addDays(from, MAX_RANGE_DAYS) < to) throw badRequest(`At most ${MAX_RANGE_DAYS} days per request`);
  return { from, to };
}

async function brandToday(tx: Tx, deps: Deps): Promise<string> {
  const b = await one<{ timezone: string }>(tx, "SELECT timezone FROM brands WHERE id = app_current_brand()");
  return localParts(deps.now(), b?.timezone ?? "UTC").day;
}

// Webhook subscription (approval-gated write) -----------------------------------------------------
export async function requestWebhookSubscription(
  tx: Tx,
  deps: Deps,
  brandId: string,
  body: { channel_id: string; fields: string[]; justification?: string },
  requestedBy: NewApproval["requestedBy"],
): Promise<{ approval_id: string }> {
  const ch = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [body.channel_id]);
  if (!ch) throw notFound("Channel");
  if (ch.kind !== "facebook_page") throw policyDenied("wrong_channel", "Webhook subscriptions are made on a Facebook Page (Instagram comments arrive through the Page linked to the account)");
  if ((await getIntegration(tx, "meta_graph")).activation_state === "disabled") throw policyDenied("integration_disabled", "The Meta Graph integration is disabled for this brand");
  const fields = [...new Set(body.fields)].sort();
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "meta.subscribe_webhooks",
    title: `Subscribe the Mikxx app to ${fields.join(", ")} events of Page ${ch.display_name ?? maskId(ch.external_id)}`,
    payload: { brand_id: brandId, channel_id: ch.id, page_id: ch.external_id, fields },
    requestedBy,
    justification: body.justification,
    targetType: "channel_account",
    targetId: ch.id,
  });
  return { approval_id: a.id };
}

registerExecutor("meta.subscribe_webhooks", async (p, { tx, deps, approval }) => {
  const brandId = String(p.brand_id);
  if (brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const ch = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [p.channel_id]);
  if (!ch || ch.kind !== "facebook_page" || ch.external_id !== p.page_id) throw new Error("The Page changed or was removed after the request");
  if ((await getIntegration(tx, "meta_graph")).activation_state === "disabled") throw new Error("Meta Graph integration is disabled");
  const fields = (p.fields as string[]).filter((f) => (WEBHOOK_FIELDS as readonly string[]).includes(f));
  if (!fields.length) throw new Error("No supported webhook fields");
  const creds = await channelCredentials(tx, deps, brandId, ch, "meta_app");
  const r = await deps.meta.subscribePageWebhooks(creds, ch.external_id, fields);
  if (!r.success) throw new Error("Meta did not confirm the subscription");
  const at = deps.now().toISOString();
  await tx.query("UPDATE channel_accounts SET metadata = metadata || $2::jsonb WHERE id = $1", [ch.id, JSON.stringify({ webhook_subscription: { fields, at, approval_id: approval.id } })]);
  await audit(tx, { brandId, actorKind: "system", action: "meta.webhooks_subscribed", targetType: "channel_account", targetId: ch.id, metadata: { fields, approval_id: approval.id } });
  return { subscribed: true, channel_id: ch.id, fields, at };
});

async function subscriptionState(tx: Tx) {
  const channels = await many<ChannelRow & { created_at: Date }>(tx, "SELECT * FROM channel_accounts WHERE kind IN ('facebook_page','instagram_account') ORDER BY kind, created_at");
  const pending = await many<{ id: string; target_id: string; created_at: Date }>(
    tx,
    "SELECT id, target_id, created_at FROM approval_requests WHERE action = 'meta.subscribe_webhooks' AND status = 'pending'",
  );
  const pendingBy = new Map(pending.map((p) => [p.target_id, p.id]));
  return channels.map((c) => {
    const sub = (c.metadata as { webhook_subscription?: { fields: string[]; at: string; approval_id: string } }).webhook_subscription ?? null;
    return {
      channel_id: c.id,
      kind: c.kind,
      external_id: c.external_id,
      display_name: c.display_name,
      subscribed: Boolean(sub),
      fields: sub?.fields ?? [],
      subscribed_at: sub?.at ?? null,
      pending_approval_id: pendingBy.get(c.id) ?? null,
      note: c.kind === "instagram_account" ? "Instagram comments need the linked Page subscribed and the app's Instagram 'comments' webhook field" : null,
    };
  });
}

// Setup wizard item ---------------------------------------------------------------------------------
const metaSyncItem: SetupItem = {
  id: "meta-sync",
  scope: "brand",
  group: "meta",
  title: "Meta sync",
  order: 190,
  permission: "integrations.manage",
  actions: () => [
    { id: "refresh", label: "Sync now" },
    { id: "permissions", label: "Permissions" },
  ],
  async status(ctx) {
    const runs = await many<{ kind: SyncKind; started_at: Date; finished_at: Date | null; ok: boolean | null; skipped: string | null; error: { errors?: { code: string; message: string; at: string }[] } | null }>(
      ctx.tx,
      "SELECT DISTINCT ON (kind) kind, started_at, finished_at, ok, skipped, error FROM meta_sync_runs ORDER BY kind, started_at DESC",
    );
    const health = await many<{ id: string; kind: string; external_id: string; display_name: string | null; health: string | null; checked_at: Date | null; permissions: { required: string[]; granted: string[]; missing: string[] } | null; error: { code: string; message: string; at: string } | null }>(
      ctx.tx,
      `SELECT c.id, c.kind, c.external_id, c.display_name, h.health, h.checked_at, h.permissions, h.error FROM channel_accounts c
       LEFT JOIN LATERAL (SELECT health, checked_at, permissions, error FROM channel_health WHERE channel_account_id = c.id ORDER BY checked_at DESC LIMIT 1) h ON true
       ORDER BY c.kind, c.created_at`,
    );
    const subs = await subscriptionState(ctx.tx);
    if (!health.length) return { state: "not_started", summary: "No Meta assets connected", entries: [] };
    const failed = runs.find((r) => r.ok === false);
    const lastSync = runs.map((r) => r.finished_at).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null;
    const missing = [...new Set(health.flatMap((h) => h.permissions?.missing ?? []))];
    const firstErr = failed?.error?.errors?.[0] ?? null;
    const state: SetupState = failed ? "error" : !runs.length ? "in_progress" : missing.length ? "connected" : "verified";
    const subscribed = subs.filter((s) => s.kind === "facebook_page" && s.subscribed).length;
    const pages = subs.filter((s) => s.kind === "facebook_page").length;
    return {
      state,
      summary: runs.length
        ? runs.map((r) => `${r.kind} ${r.ok === false ? "failed" : r.skipped ? `skipped (${r.skipped})` : r.ok ? "ok" : "running"}`).join(" · ") + (pages ? ` · comments ${subscribed}/${pages} pages` : "")
        : "Not synced yet",
      last_sync_at: lastSync ? lastSync.toISOString() : null,
      error: firstErr ? { code: firstErr.code, message: firstErr.message, at: firstErr.at } : null,
      permissions: health.some((h) => h.permissions)
        ? { required: [...new Set(health.flatMap((h) => h.permissions?.required ?? []))], granted: [...new Set(health.flatMap((h) => h.permissions?.granted ?? []))], missing }
        : null,
      entries: health.map((h) => ({
        id: h.id,
        label: `${h.kind} ${h.display_name ?? maskId(h.external_id)}`,
        state: (h.error ? "error" : !h.health ? "connected" : h.health === "ok" ? "verified" : h.health === "unknown" ? "connected" : "error") as SetupState,
        masked: { id: maskId(h.external_id), ...(h.health ? { health: h.health } : {}) },
        last_sync_at: h.checked_at ? h.checked_at.toISOString() : null,
        error: h.error ?? null,
      })),
    };
  },
  async run(): Promise<SetupActionResult> {
    throw badRequest("Unsupported action");
  },
  async runDirect(ctx, action): Promise<SetupActionResult | undefined> {
    if (action !== "refresh" && action !== "permissions") return undefined;
    const user = requireHuman(ctx.req);
    const kinds: SyncKind[] = action === "refresh" ? SYNC_KINDS : ["health"];
    const results = await syncMeta(ctx.deps, ctx.brandId!, kinds, { actor: { kind: "user", id: user.id } });
    const failed = results.filter((r) => !r.ok);
    if (failed.length) return { ok: false, state: "error", message: failed[0]!.errors[0]?.message ?? `${failed[0]!.kind} failed`, detail: { results } };
    const health = results.find((r) => r.kind === "health");
    const missing = health?.counts.missing_permissions ?? 0;
    return {
      ok: true,
      state: missing ? "connected" : "verified",
      message: action === "permissions" ? (missing ? `${missing} asset(s) missing permissions` : "All permissions granted") : "Synced",
      detail: { results },
    };
  },
};
registerSetupItem(metaSyncItem);

// Routes ----------------------------------------------------------------------------------------------
export default async function metaRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.post("/v1/brands/:brandId/meta/sync", { schema: doc("meta", "Sync now: ad spend, health, insights (read-only; people only)", { params: BrandParams, body: SyncBody }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(SyncBody, req.body ?? {});
      authorize(req, brandId, "integrations.manage");
      const user = requireHuman(req);
      if (body.since && body.until && addDays(body.since, MAX_RANGE_DAYS) < body.until) throw badRequest(`At most ${MAX_RANGE_DAYS} days per sync`);
      const results = await syncMeta(deps, brandId, body.kinds, { actor: { kind: "user", id: user.id }, since: body.since, until: body.until });
      return { results: results.map(({ retryable: _r, ...r }) => r) };
    });

    s.get("/v1/brands/:brandId/meta/health", { schema: doc("meta", "Latest health, permissions and sync runs per Meta asset", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "brand.read");
      return db.brand(brandId, async (tx) => {
        const items = await many<Record<string, unknown> & { kind: keyof typeof CHANNEL_SPEC }>(
          tx,
          `SELECT c.id AS channel_id, c.kind, c.external_id, c.display_name, h.health, h.checked_at, h.fields, h.permissions, h.error
             FROM channel_accounts c
             LEFT JOIN LATERAL (SELECT health, checked_at, fields, permissions, error FROM channel_health WHERE channel_account_id = c.id ORDER BY checked_at DESC LIMIT 1) h ON true
            ORDER BY c.kind, c.created_at`,
        );
        const runs = await many(tx, "SELECT DISTINCT ON (kind) id, kind, trigger, local_day, started_at, finished_at, ok, skipped, counts, error FROM meta_sync_runs ORDER BY kind, started_at DESC");
        return { items: items.map((i) => ({ ...i, required_permissions: CHANNEL_SPEC[i.kind]?.required ?? [] })), runs };
      });
    });

    s.get("/v1/brands/:brandId/meta/insights", { schema: doc("meta", "Daily Page and Instagram insights", { params: BrandParams, query: Range }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(Range, req.query);
      authorize(req, brandId, "analytics.read");
      return db.brand(brandId, async (tx) => {
        const { from, to } = range(q, await brandToday(tx, deps), 30);
        const items = await many(
          tx,
          `SELECT i.channel_account_id AS channel_id, c.kind, i.metric, to_char(i.day, 'YYYY-MM-DD') AS day, i.value, i.synced_at
             FROM social_insights_daily i JOIN channel_accounts c ON c.id = i.channel_account_id
            WHERE i.day BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR i.channel_account_id = $3)
            ORDER BY i.day, c.kind, i.metric`,
          [from, to, q.channel_id ?? null],
        );
        return { from, to, items };
      });
    });

    s.get("/v1/brands/:brandId/ads/insights", { schema: doc("ads", "Synced daily ad spend per account and campaign (minor units)", { params: BrandParams, query: Range }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(Range, req.query);
      authorize(req, brandId, "ads.read");
      return db.brand(brandId, async (tx) => {
        const { from, to } = range(q, await brandToday(tx, deps), 30);
        const params = [from, to, q.channel_id ?? null];
        const where = "day BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR channel_account_id = $3)";
        const campaigns = await many(
          tx,
          `SELECT a.channel_account_id AS channel_id, a.external_campaign_id, a.campaign_name, m.id AS ad_campaign_id, to_char(a.day, 'YYYY-MM-DD') AS day,
                  a.currency, a.spend_minor, a.impressions, a.clicks, a.leads, a.synced_at
             FROM ad_insights_daily a LEFT JOIN ad_campaigns m ON m.external_campaign_id = a.external_campaign_id AND a.external_campaign_id <> ''
            WHERE a.day BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR a.channel_account_id = $3) ORDER BY a.day, a.external_campaign_id`,
          params,
        );
        const accounts = await many(
          tx,
          `SELECT channel_account_id AS channel_id, to_char(day, 'YYYY-MM-DD') AS day, currency, sum(spend_minor)::bigint AS spend_minor,
                  sum(impressions)::bigint AS impressions, sum(clicks)::bigint AS clicks, sum(leads)::bigint AS leads
             FROM ad_insights_daily WHERE ${where} GROUP BY channel_account_id, day, currency ORDER BY day`,
          params,
        );
        const totals = await many(
          tx,
          `SELECT currency, sum(spend_minor)::bigint AS spend_minor, sum(impressions)::bigint AS impressions, sum(clicks)::bigint AS clicks, sum(leads)::bigint AS leads
             FROM ad_insights_daily WHERE ${where} GROUP BY currency ORDER BY currency`,
          params,
        );
        return { from, to, accounts, campaigns, totals };
      });
    });

    s.get("/v1/brands/:brandId/social/comments", { schema: doc("social", "Comments received on the brand's Pages and Instagram accounts", { params: BrandParams, query: CommentQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(CommentQuery, req.query);
      authorize(req, brandId, "social.read");
      const items = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT id, platform, channel_account_id AS channel_id, external_comment_id, external_post_id, parent_comment_id, author_external_id,
                  author_name, text, created_at, received_at, edited_at, removed_at, status
             FROM social_comments
            WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR platform = $2) AND ($3::uuid IS NULL OR channel_account_id = $3)
            ORDER BY received_at DESC LIMIT $4 OFFSET $5`,
          [q.status ?? null, q.platform ?? null, q.channel_id ?? null, q.limit, q.offset],
        ),
      );
      return { items };
    });

    s.patch("/v1/brands/:brandId/social/comments/:id", { schema: doc("social", "Mark a comment new, seen, replied or hidden (local status only; nothing changes on Meta)", { params: IdParams, body: CommentPatch }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(CommentPatch, req.body);
      const a = actorOf(authorize(req, brandId, "social.write"));
      return db.brand(brandId, async (tx) => {
        const prev = await one<{ status: string }>(tx, "SELECT status FROM social_comments WHERE id = $1 FOR UPDATE", [id]);
        if (!prev) throw notFound("Comment");
        await tx.query("UPDATE social_comments SET status = $2 WHERE id = $1", [id, body.status]);
        if (prev.status !== body.status) await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "social.comment_status", targetType: "social_comment", targetId: id, metadata: { from: prev.status, to: body.status } });
        return { id, status: body.status };
      });
    });

    s.get("/v1/brands/:brandId/meta/webhook-subscriptions", { schema: doc("meta", "Comment/leadgen webhook subscription state per Page and Instagram account", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "brand.read");
      return { items: await db.brand(brandId, (tx) => subscriptionState(tx)) };
    });

    s.post("/v1/brands/:brandId/meta/webhook-subscriptions", { schema: doc("meta", "Ask for approval to subscribe a Page to webhook fields", { params: BrandParams, body: SubscribeBody }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(SubscribeBody, req.body);
      const p = authorize(req, brandId, "integrations.manage");
      requireHuman(req);
      const out = await db.brand(brandId, (tx) => requestWebhookSubscription(tx, deps, brandId, body, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id });
    });
  });
}
