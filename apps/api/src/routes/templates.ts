import { emitEvent } from "../engine/events.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { approvalSummary, registerExecutor, requestApproval } from "../services/approvals.ts";
import { channelCredentials, getChannel } from "../services/credentials.ts";
import { pauseCampaignsForTemplate } from "../services/whatsapp.ts";

const Component = z.object({ type: z.string().min(1).max(20) }).passthrough();
const NewTemplate = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/, "lowercase letters, digits and underscores only"),
  language: z.string().min(2).max(10),
  category: z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"]),
  components: z.array(Component).min(1).max(10),
});
const ListQuery = Paging.extend({ status: z.enum(["DRAFT", "PENDING", "APPROVED", "REJECTED", "PAUSED", "DISABLED"]).optional() });
const Submit = z.object({ justification: z.string().max(1000).optional() });

interface TemplateRow {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  components: unknown[];
  meta_template_id: string | null;
}

/** Meta returns statuses such as IN_APPEAL / PENDING_DELETION; map to the stored set. */
function mapStatus(s: string): string {
  const up = s.toUpperCase();
  if (["APPROVED", "REJECTED", "PAUSED", "DISABLED", "PENDING"].includes(up)) return up;
  if (up === "IN_APPEAL") return "PENDING";
  return "DISABLED";
}

async function wabaCredentials(tx: Tx, deps: Deps, brandId: string) {
  const waba = await getChannel(tx, "waba");
  if (!waba) throw badRequest("No WhatsApp Business Account (channel kind 'waba') is connected for this brand");
  return { waba, creds: await channelCredentials(tx, deps, brandId, waba, "whatsapp") };
}

/** Runs after a human approves template.submit: sends the template to Meta for review. */
async function submitApproved(tx: Tx, deps: Deps, brandId: string, payload: Record<string, unknown>) {
  const t = await one<TemplateRow>(tx, "SELECT * FROM message_templates WHERE id = $1 FOR UPDATE", [payload.template_id]);
  if (!t) throw new Error("Template no longer exists");
  if (t.status !== "DRAFT" && t.status !== "REJECTED") throw new Error(`Template is ${t.status}; only DRAFT or REJECTED templates can be submitted`);
  // The approved payload carries the exact content reviewed; refuse if the row changed since.
  if (JSON.stringify(t.components) !== JSON.stringify(payload.components) || t.category !== payload.category) {
    throw new Error("Template changed after approval was requested; request a new approval");
  }
  const { waba, creds } = await wabaCredentials(tx, deps, brandId);
  const res = await deps.meta.submitTemplate(creds, waba.external_id, { name: t.name, language: t.language, category: t.category, components: t.components });
  await tx.query("UPDATE message_templates SET status = $2, meta_template_id = $3, synced_at = now() WHERE id = $1", [t.id, mapStatus(res.status || "PENDING"), res.id]);
  await audit(tx, { brandId, actorKind: "system", action: "template.submitted", targetType: "message_template", targetId: t.id, metadata: { meta_template_id: res.id, status: res.status } });
  return { meta_template_id: res.id, status: mapStatus(res.status || "PENDING") };
}

export default async function templateRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  registerExecutor("template.submit", (payload, { tx, approval }) => {
    if (!approval.brand_id) throw new Error("template.submit needs a brand");
    return submitApproved(tx, deps, approval.brand_id, payload);
  });

  app.register(async (r) => {
    r.addHook("preHandler", app.authenticate);

    r.get("/v1/brands/:brandId/templates", { schema: doc("templates", "List WhatsApp templates", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "templates.read");
      const items = await db.brand(brandId, (tx) =>
        many(tx, "SELECT * FROM message_templates WHERE ($1::text IS NULL OR status = $1) ORDER BY name, language LIMIT $2 OFFSET $3", [q.status ?? null, q.limit, q.offset]),
      );
      return { items };
    });

    r.post("/v1/brands/:brandId/templates", { schema: doc("templates", "Create a local DRAFT template", { params: BrandParams, body: NewTemplate }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewTemplate, req.body);
      const p = authorize(req, brandId, "templates.write");
      const a = actorOf(p);
      const t = await db.brand(brandId, async (tx) => {
        const dup = await one(tx, "SELECT id FROM message_templates WHERE name = $1 AND language = $2", [body.name, body.language]);
        if (dup) throw conflict("A template with this name and language exists");
        const row = await one<{ id: string }>(
          tx,
          "INSERT INTO message_templates (brand_id, name, language, category, components) VALUES ($1,$2,$3,$4,$5) RETURNING *",
          [brandId, body.name, body.language, body.category, JSON.stringify(body.components)],
        );
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "template.created", targetType: "message_template", targetId: row!.id, metadata: { name: body.name, category: body.category } });
        return row;
      });
      return reply.status(201).send(t);
    });

    r.post("/v1/brands/:brandId/templates/:id/submit", { schema: doc("templates", "Request approval to submit to Meta review", { params: IdParams, body: Submit }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Submit, req.body ?? {});
      const p = authorize(req, brandId, "templates.write");
      const approval = await db.brand(brandId, async (tx) => {
        const t = await one<TemplateRow>(tx, "SELECT * FROM message_templates WHERE id = $1", [id]);
        if (!t) throw notFound("Template");
        if (t.status !== "DRAFT" && t.status !== "REJECTED") throw conflict(`Template is ${t.status}; only DRAFT or REJECTED templates can be submitted`);
        return requestApproval(tx, deps, {
          brandId,
          action: "template.submit",
          title: `Submit WhatsApp template ${t.name} (${t.language}, ${t.category}) to Meta`,
          payload: { template_id: t.id, name: t.name, language: t.language, category: t.category, components: t.components },
          requestedBy: p,
          justification: body.justification,
          targetType: "message_template",
          targetId: t.id,
        });
      });
      return reply.status(202).send({ approval: approvalSummary(approval) });
    });

    r.post("/v1/brands/:brandId/templates/sync", { schema: doc("templates", "Pull template statuses from Meta", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const p = authorize(req, brandId, "templates.write");
      const a = actorOf(p);
      const { waba, creds } = await db.brand(brandId, (tx) => wabaCredentials(tx, deps, brandId));
      // External call outside any transaction.
      const remote = await deps.meta.listTemplates(creds, waba.external_id);
      return db.brand(brandId, async (tx) => {
        let updated = 0;
        let created = 0;
        for (const t of remote) {
          const category = ["MARKETING", "UTILITY", "AUTHENTICATION"].includes(t.category) ? t.category : "UTILITY";
          const before = await one<{ status: string }>(tx, "SELECT status FROM message_templates WHERE name = $1 AND language = $2", [t.name, t.language]);
          const res = await one<{ inserted: boolean; id: string; status: string }>(
            tx,
            `INSERT INTO message_templates (brand_id, name, language, category, status, components, meta_template_id, synced_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,now())
             ON CONFLICT (brand_id, name, language) DO UPDATE
               SET status = EXCLUDED.status, category = EXCLUDED.category, components = EXCLUDED.components,
                   meta_template_id = EXCLUDED.meta_template_id, synced_at = now()
             RETURNING (xmax = 0) AS inserted, id, status`,
            [brandId, t.name, t.language, category, mapStatus(t.status), JSON.stringify(t.components ?? []), t.id],
          );
          if (res?.inserted) created++;
          else updated++;
          if (res && before && before.status !== res.status) {
            await emitEvent(tx, brandId, "template.status_changed", { template_id: res.id, status: res.status, previous: before.status, reason: (t as { rejected_reason?: string }).rejected_reason ?? null });
            await pauseCampaignsForTemplate(tx, brandId, res.id, res.status);
          }
        }
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "template.synced", targetType: "channel_account", targetId: waba.id, metadata: { created, updated } });
        return { synced: remote.length, created, updated };
      });
    });
  });
}
