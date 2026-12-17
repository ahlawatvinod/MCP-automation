import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { notFound, policyDenied } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import {
  getCaps,
  onActivateApproved,
  onBudgetApproved,
  onCreateApproved,
  onSetCapsApproved,
  pauseAdCampaign,
  requestActivate,
  requestBudget,
  requestCreate,
  requestSetCaps,
  spendSnapshot,
  type AdCampaignRow,
} from "../services/ads.ts";
import { registerExecutor } from "../services/approvals.ts";
import { syncWithApproval } from "../services/campaigns.ts";

const Minor = z.number().int().min(0).max(1e13);
const Caps = z.object({
  daily_cap_minor: Minor,
  monthly_cap_minor: Minor,
  per_change_max_pct: z.number().int().min(1).max(100).default(20),
  currency: z.string().regex(/^[A-Z]{3}$/).default("INR"),
  justification: z.string().max(2000).optional(),
});
const NewAdCampaign = z.object({
  ad_account_id: z.string().uuid(),
  name: z.string().min(1).max(200),
  objective: z.enum(["OUTCOME_AWARENESS", "OUTCOME_TRAFFIC", "OUTCOME_ENGAGEMENT", "OUTCOME_LEADS", "OUTCOME_APP_PROMOTION", "OUTCOME_SALES"]),
  daily_budget_minor: Minor,
  targeting: z.record(z.string(), z.unknown()).default({}),
  creative: z.record(z.string(), z.unknown()).default({}),
});
const Budget = z.object({ daily_budget_minor: Minor });
const ListQuery = Paging.extend({ status: z.string().optional() });

registerExecutor("budget.set_caps", (p, { tx, approval }) => onSetCapsApproved(tx, approval.brand_id, p));
registerExecutor("ads.create_campaign", (p, { tx, deps, approval }) => onCreateApproved(tx, deps, approval.brand_id, p));
registerExecutor("ads.activate", (p, { tx, deps, approval }) => onActivateApproved(tx, deps, approval.brand_id, p));
registerExecutor("ads.set_budget", (p, { tx, deps, approval }) => onBudgetApproved(tx, deps, approval, p));
registerExecutor("ads.set_budget_over_cap", (p, { tx, deps, approval }) => onBudgetApproved(tx, deps, approval, p));

export default async function adsRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/ads/budget", { schema: doc("ads", "Spend caps and current usage (minor units)", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "ads.read");
      return db.brand(brandId, async (tx) => {
        const caps = await getCaps(tx);
        const snap = await spendSnapshot(tx, deps.now());
        // Today's spend in the brand's timezone, from the read-only Meta insights sync (all ad accounts).
        const today = await tx.query<{ s: string }>(
          `SELECT coalesce(sum(i.spend_minor),0)::bigint AS s FROM ad_insights_daily i JOIN brands b ON b.id = i.brand_id
            WHERE i.brand_id = $1 AND i.day = ($2::timestamptz AT TIME ZONE b.timezone)::date`,
          [brandId, deps.now()],
        );
        return {
          currency: caps.currency,
          daily_cap_minor: caps.dailyCapMinor,
          monthly_cap_minor: caps.monthlyCapMinor,
          per_change_max_pct: caps.perChangeMaxPct,
          active_daily_minor: snap.otherActiveDailyMinor,
          month_spent_minor: snap.monthSpentMinor,
          spent_today_minor: Number(today.rows[0]?.s ?? 0),
          days_left_in_month: snap.daysLeftInMonth,
        };
      });
    });

    // Changing caps always needs a superadmin's approval (budget.set_caps), even when a superadmin asks.
    s.put("/v1/brands/:brandId/ads/budget", { schema: doc("ads", "Request new spend caps (superadmin approval)", { params: BrandParams, body: Caps }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(Caps, req.body);
      const p = authorize(req, brandId, "ads.write");
      if (body.daily_cap_minor > body.monthly_cap_minor) throw policyDenied("invalid_caps", "Daily cap cannot exceed the monthly cap");
      const { justification, ...caps } = body;
      const out = await db.brand(brandId, (tx) => requestSetCaps(tx, deps, brandId, caps, p, justification));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id });
    });

    s.get("/v1/brands/:brandId/ads/campaigns", { schema: doc("ads", "List ad campaigns", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "ads.read");
      const items = await db.brand(brandId, async (tx) => {
        const rows = await many<AdCampaignRow>(
          tx,
          "SELECT * FROM ad_campaigns WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3",
          [q.status ?? null, q.limit, q.offset],
        );
        for (const r of rows) r.status = await syncWithApproval(tx, "ad_campaigns", r, deps.now());
        return rows;
      });
      return { items };
    });

    s.post("/v1/brands/:brandId/ads/campaigns", { schema: doc("ads", "Create a draft ad campaign (nothing is sent to Meta)", { params: BrandParams, body: NewAdCampaign }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewAdCampaign, req.body);
      const p = authorize(req, brandId, "ads.write");
      const actor = actorOf(p);
      const row = await db.brand(brandId, async (tx) => {
        const ch = await one<{ kind: string }>(tx, "SELECT kind FROM channel_accounts WHERE id = $1", [body.ad_account_id]);
        if (!ch) throw notFound("Ad account");
        if (ch.kind !== "ad_account") throw policyDenied("wrong_channel", "ad_account_id must be an ad_account channel");
        const caps = await getCaps(tx);
        const c = await one<{ id: string }>(
          tx,
          `INSERT INTO ad_campaigns (brand_id, ad_account_id, name, objective, daily_budget_minor, currency, targeting, creative, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [brandId, body.ad_account_id, body.name, body.objective, body.daily_budget_minor, caps.currency, body.targeting, body.creative, `${actor.kind}:${actor.id}`],
        );
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "ads.draft_created", targetType: "ad_campaign", targetId: c!.id, metadata: { daily_budget_minor: body.daily_budget_minor } });
        return c;
      });
      return reply.status(201).send(row);
    });

    s.get("/v1/brands/:brandId/ads/campaigns/:id", { schema: doc("ads", "One ad campaign with spend", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "ads.read");
      return db.brand(brandId, async (tx) => {
        const c = await one<AdCampaignRow>(tx, "SELECT * FROM ad_campaigns WHERE id = $1", [id]);
        if (!c) throw notFound("Ad campaign");
        c.status = await syncWithApproval(tx, "ad_campaigns", c, deps.now());
        const spend = await many(tx, "SELECT day, spend_minor, impressions, clicks, leads FROM ad_spend_daily WHERE ad_campaign_id = $1 ORDER BY day DESC LIMIT 31", [id]);
        return { ...c, spend };
      });
    });

    s.post("/v1/brands/:brandId/ads/campaigns/:id/request-create", { schema: doc("ads", "Ask for approval to create the campaign PAUSED on Meta", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "ads.write");
      const out = await db.brand(brandId, (tx) => requestCreate(tx, deps, brandId, id, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id, budget: out.budget });
    });

    s.post("/v1/brands/:brandId/ads/campaigns/:id/request-activate", { schema: doc("ads", "Ask two approvers to start spending", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "ads.write");
      const out = await db.brand(brandId, (tx) => requestActivate(tx, deps, brandId, id, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id });
    });

    s.post("/v1/brands/:brandId/ads/campaigns/:id/request-budget", { schema: doc("ads", "Ask to change the daily budget (budget guard)", { params: IdParams, body: Budget }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Budget, req.body);
      const p = authorize(req, brandId, "ads.write");
      const out = await db.brand(brandId, (tx) => requestBudget(tx, deps, brandId, id, body.daily_budget_minor, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id, budget: out.budget });
    });

    s.post("/v1/brands/:brandId/ads/campaigns/:id/pause", { schema: doc("ads", "Pause now (no approval needed)", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "ads.write");
      return db.brand(brandId, (tx) => pauseAdCampaign(tx, deps, brandId, id, actorOf(p)));
    });
  });
}
