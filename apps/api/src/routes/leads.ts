import { emitEvent } from "../engine/events.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { notFound } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { createLead, rescoreLead } from "../services/leads.ts";

const STAGES = ["new", "contacted", "qualified", "proposal", "won", "lost", "customer"] as const;

const NewLead = z.object({
  source: z.enum(["meta_lead_ad", "website_form", "whatsapp", "instagram_dm", "manual", "import"]),
  external_id: z.string().max(200).optional(),
  form_id: z.string().max(200).optional(),
  contact: z.object({ phone: z.string().optional(), email: z.string().email().optional(), name: z.string().max(200).optional() }),
  payload: z.record(z.string(), z.unknown()).default({}),
  consent: z
    .object({ marketing: z.boolean(), evidence: z.record(z.string(), z.unknown()).optional() })
    .refine((c) => !c.marketing || (c.evidence && Object.keys(c.evidence).length > 0), { message: "Marketing consent requires evidence" })
    .optional(),
});
const LeadQuery = Paging.extend({ status: z.string().optional(), source: z.string().optional() });
const Stage = z.object({ crm_stage: z.enum(STAGES), note: z.string().max(2000).optional() });
const Activity = z.object({
  kind: z.enum(["note", "call", "email", "meeting", "task", "message"]),
  summary: z.string().min(1).max(4000),
  due_at: z.string().datetime().optional(),
  done: z.boolean().default(false),
});

export default async function leadsRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app.deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    // Leads ------------------------------------------------------------------------------
    s.get("/v1/brands/:brandId/leads", { schema: doc("leads", "List leads", { params: BrandParams, query: LeadQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(LeadQuery, req.query);
      authorize(req, brandId, "leads.read");
      return {
        items: await db.brand(brandId, (tx) =>
          many(
            tx,
            `SELECT l.*, c.name AS contact_name, c.phone_e164, c.email FROM leads l LEFT JOIN contacts c ON c.id = l.contact_id
              WHERE ($1::text IS NULL OR l.status = $1) AND ($2::text IS NULL OR l.source = $2)
              ORDER BY l.created_at DESC LIMIT $3 OFFSET $4`,
            [q.status ?? null, q.source ?? null, q.limit, q.offset],
          ),
        ),
      };
    });

    s.post("/v1/brands/:brandId/leads", { schema: doc("leads", "Capture a lead (consent only with evidence)", { params: BrandParams, body: NewLead }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewLead, req.body);
      const p = authorize(req, brandId, "leads.write");
      const actor = actorOf(p);
      const out = await db.brand(brandId, async (tx) => {
        const r = await createLead(tx, brandId, {
          source: body.source,
          externalId: body.external_id,
          formId: body.form_id,
          contact: body.contact,
          payload: body.payload,
          consent: body.consent,
        });
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "lead.captured", targetType: "lead", targetId: r.lead_id });
        const lead = await one(tx, "SELECT * FROM leads WHERE id = $1", [r.lead_id]);
        return { ...r, lead };
      });
      return reply.status(out.created ? 201 : 200).send(out);
    });

    s.get("/v1/brands/:brandId/leads/:id", { schema: doc("leads", "One lead", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "leads.read");
      const lead = await db.brand(brandId, (tx) => one(tx, "SELECT * FROM leads WHERE id = $1", [id]));
      if (!lead) throw notFound("Lead");
      return lead;
    });

    s.post("/v1/brands/:brandId/leads/:id/score", { schema: doc("leads", "Re-score a lead (rule-based, explained)", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "leads.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const r = await rescoreLead(tx, id);
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "lead.scored", targetType: "lead", targetId: id, metadata: { score: r.score } });
        return { id, ...r };
      });
    });

    // CRM ----------------------------------------------------------------------------------
    s.patch("/v1/brands/:brandId/contacts/:id/stage", { schema: doc("crm", "Move a contact to a pipeline stage", { params: IdParams, body: Stage }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Stage, req.body);
      const p = authorize(req, brandId, "contacts.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const before = await one<{ crm_stage: string }>(tx, "SELECT crm_stage FROM contacts WHERE id = $1 FOR UPDATE", [id]);
        if (!before) throw notFound("Contact");
        await tx.query("UPDATE contacts SET crm_stage = $2 WHERE id = $1", [id, body.crm_stage]);
        await tx.query("INSERT INTO crm_activities (brand_id, contact_id, kind, summary, done, created_by) VALUES ($1,$2,'stage_change',$3,true,$4)", [
          brandId, id, `${before.crm_stage} → ${body.crm_stage}${body.note ? `: ${body.note}` : ""}`, `${actor.kind}:${actor.id}`,
        ]);
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "crm.stage_changed", targetType: "contact", targetId: id, metadata: { from: before.crm_stage, to: body.crm_stage } });
        if (before.crm_stage !== body.crm_stage) await emitEvent(tx, brandId, "contact.stage_changed", { contactId: id, crm_stage: body.crm_stage, previous: before.crm_stage });
        return { id, crm_stage: body.crm_stage, previous: before.crm_stage };
      });
    });

    s.get("/v1/brands/:brandId/contacts/:id/activities", { schema: doc("crm", "CRM activity timeline", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "contacts.read");
      return { items: await db.brand(brandId, (tx) => many(tx, "SELECT * FROM crm_activities WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 200", [id])) };
    });

    s.post("/v1/brands/:brandId/contacts/:id/activities", { schema: doc("crm", "Add a note, call, meeting or task", { params: IdParams, body: Activity }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Activity, req.body);
      const p = authorize(req, brandId, "contacts.write");
      const actor = actorOf(p);
      const row = await db.brand(brandId, async (tx) => {
        if (!(await one(tx, "SELECT 1 FROM contacts WHERE id = $1", [id]))) throw notFound("Contact");
        const a = await one<{ id: string }>(
          tx,
          "INSERT INTO crm_activities (brand_id, contact_id, kind, summary, due_at, done, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
          [brandId, id, body.kind, body.summary, body.due_at ?? null, body.done, `${actor.kind}:${actor.id}`],
        );
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "crm.activity_added", targetType: "contact", targetId: id, metadata: { kind: body.kind } });
        return a;
      });
      return reply.status(201).send(row);
    });

    s.get("/v1/brands/:brandId/crm/pipeline", { schema: doc("crm", "Contacts per pipeline stage", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "contacts.read");
      const rows = await db.brand(brandId, (tx) =>
        many<{ crm_stage: string; n: number; avg_score: number }>(
          tx,
          "SELECT crm_stage, count(*)::int AS n, coalesce(round(avg(lead_score)),0)::int AS avg_score FROM contacts GROUP BY crm_stage",
        ),
      );
      const by = Object.fromEntries(rows.map((r) => [r.crm_stage, r]));
      return { stages: STAGES.map((stage) => ({ stage, count: by[stage]?.n ?? 0, avg_lead_score: by[stage]?.avg_score ?? 0 })) };
    });
  });
}
