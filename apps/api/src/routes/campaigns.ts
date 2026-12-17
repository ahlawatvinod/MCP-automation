import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import {
  getCampaign,
  onLaunchApproved,
  pauseCampaign,
  requestLaunch,
  resolveAudience,
  resumeCampaign,
  summariseAudience,
  syncWithApproval,
} from "../services/campaigns.ts";
import { notFound, policyDenied } from "../errors.ts";

const AudienceFilter = z
  .object({
    tags: z.array(z.string().min(1)).optional(),
    crm_stage: z.union([z.string(), z.array(z.string())]).optional(),
    min_lead_score: z.number().int().min(0).max(100).optional(),
  })
  .strict();

const NewCampaign = z.object({
  name: z.string().min(1).max(160),
  template_id: z.string().uuid(),
  template_params: z.record(z.string(), z.unknown()).default({}),
  audience_filter: AudienceFilter.default({}),
  scheduled_at: z.string().datetime().optional(),
});
const ListQuery = Paging.extend({ status: z.string().optional() });

export default async function campaignsRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  registerExecutor("campaign.launch", (payload, { tx, approval }) => onLaunchApproved(tx, deps, approval.brand_id, payload));
  registerExecutor("campaign.launch_large", (payload, { tx, approval }) => onLaunchApproved(tx, deps, approval.brand_id, payload));

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/campaigns", { schema: doc("campaigns", "List campaigns", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "campaigns.read");
      return {
        items: await db.brand(brandId, async (tx) => {
          const rows = await many<{ id: string; status: string; approval_id: string | null }>(
            tx,
            "SELECT * FROM campaigns WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3",
            [q.status ?? null, q.limit, q.offset],
          );
          for (const r of rows) r.status = await syncWithApproval(tx, "campaigns", r, deps.now());
          return rows;
        }),
      };
    });

    s.post("/v1/brands/:brandId/campaigns", { schema: doc("campaigns", "Create a campaign draft", { params: BrandParams, body: NewCampaign }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewCampaign, req.body);
      const p = authorize(req, brandId, "campaigns.write");
      const actor = actorOf(p);
      const row = await db.brand(brandId, async (tx) => {
        const t = await one<{ category: string }>(tx, "SELECT category FROM message_templates WHERE id = $1", [body.template_id]);
        if (!t) throw notFound("Template");
        if (t.category !== "MARKETING") throw policyDenied("template_category_mismatch", "Campaigns need a MARKETING template");
        const c = await one<{ id: string }>(
          tx,
          `INSERT INTO campaigns (brand_id, name, template_id, template_params, audience_filter, scheduled_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [brandId, body.name, body.template_id, body.template_params, body.audience_filter, body.scheduled_at ?? null, `${actor.kind}:${actor.id}`],
        );
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "campaign.created", targetType: "campaign", targetId: c!.id });
        return c;
      });
      return reply.status(201).send(row);
    });

    s.get("/v1/brands/:brandId/campaigns/:id", { schema: doc("campaigns", "Campaign with stats and recipient summary", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "campaigns.read");
      return db.brand(brandId, async (tx) => {
        const c = await getCampaign(tx, id);
        c.status = await syncWithApproval(tx, "campaigns", c, deps.now());
        const recipients = await many<{ status: string; skip_reason: string | null; n: number }>(
          tx,
          "SELECT status, skip_reason, count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1 GROUP BY status, skip_reason ORDER BY status",
          [id],
        );
        return { ...c, recipients };
      });
    });

    s.post("/v1/brands/:brandId/campaigns/:id/preview-audience", { schema: doc("campaigns", "Eligible audience after consent, opt-out and frequency rules", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "campaigns.read");
      return db.brand(brandId, async (tx) => {
        const c = await getCampaign(tx, id);
        return summariseAudience(await resolveAudience(tx, brandId, c.audience_filter, deps.now()));
      });
    });

    s.post("/v1/brands/:brandId/campaigns/:id/request-launch", { schema: doc("campaigns", "Ask for approval to send (bulk marketing is always approval-gated)", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "campaigns.write");
      const out = await db.brand(brandId, (tx) => requestLaunch(tx, deps, brandId, id, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id, audience: out.audience });
    });

    s.post("/v1/brands/:brandId/campaigns/:id/pause", { schema: doc("campaigns", "Pause sending immediately", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "campaigns.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const status = await pauseCampaign(tx, id);
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "campaign.paused", targetType: "campaign", targetId: id });
        return { id, status };
      });
    });

    s.post("/v1/brands/:brandId/campaigns/:id/resume", { schema: doc("campaigns", "Resume a paused, already-approved campaign", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "campaigns.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const status = await resumeCampaign(tx, deps, brandId, id);
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "campaign.resumed", targetType: "campaign", targetId: id });
        return { id, status };
      });
    });

    s.post("/v1/brands/:brandId/campaigns/:id/cancel", { schema: doc("campaigns", "Cancel a draft, paused or approved campaign", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "campaigns.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const r = await tx.query(
          "UPDATE campaigns SET status = 'cancelled' WHERE id = $1 AND status IN ('draft','rejected','approved','paused') RETURNING id",
          [id],
        );
        if (!r.rowCount) throw policyDenied("invalid_state", "Only draft, rejected, approved or paused campaigns can be cancelled");
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "campaign.cancelled", targetType: "campaign", targetId: id });
        return { id, status: "cancelled" };
      });
    });
  });
}
