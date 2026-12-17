import type { FastifyInstance } from "fastify";
import { toE164 } from "@mikxx/core";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";

const NewContact = z.object({
  phone: z.string().min(6).max(32),
  name: z.string().max(200).optional(),
  email: z.string().email().optional(),
  locale: z.string().max(10).optional(),
  tags: z.array(z.string().max(50)).max(50).optional(),
  source: z.string().max(50).default("manual"),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
const ContactPatch = NewContact.omit({ phone: true, source: true }).partial();
const ListQuery = Paging.extend({ q: z.string().max(100).optional(), tag: z.string().optional(), stage: z.string().optional() });
const Evidence = z.record(z.string(), z.unknown());
const Consent = z
  .object({
    channel: z.enum(["whatsapp", "email", "sms", "messenger", "instagram"]),
    purpose: z.enum(["marketing", "transactional", "support"]),
    status: z.enum(["granted", "revoked"]),
    source: z.string().min(2).max(50),
    evidence: Evidence.default({}),
  })
  .refine((c) => c.status === "revoked" || Object.keys(c.evidence).length > 0, {
    message: "Granting consent needs evidence (form id, message id, wording shown, timestamp)",
    path: ["evidence"],
  });
const OptOut = z.object({ reason: z.string().max(500).optional(), requested_via: z.string().max(50).default("admin") });

export default async function contactRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (r) => {
    r.addHook("preHandler", app.authenticate);

    r.get("/v1/brands/:brandId/contacts", { schema: doc("contacts", "List contacts", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "contacts.read");
      const items = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT id, phone_e164, wa_id, email, name, locale, source, tags, crm_stage, lead_score, opted_out_at, last_inbound_at, created_at
             FROM contacts
            WHERE ($1::text IS NULL OR name ILIKE '%' || $1 || '%' OR phone_e164 LIKE '%' || $1 || '%' OR email::text ILIKE '%' || $1 || '%')
              AND ($2::text IS NULL OR $2 = ANY(tags)) AND ($3::text IS NULL OR crm_stage = $3)
            ORDER BY created_at DESC LIMIT $4 OFFSET $5`,
          [q.q ?? null, q.tag ?? null, q.stage ?? null, q.limit, q.offset],
        ),
      );
      return { items };
    });

    r.post("/v1/brands/:brandId/contacts", { schema: doc("contacts", "Create a contact", { params: BrandParams, body: NewContact }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewContact, req.body);
      const p = authorize(req, brandId, "contacts.write");
      const phone = toE164(body.phone);
      if (!phone) throw badRequest("Phone number could not be normalised to E.164");
      const created = await db.brand(brandId, async (tx) => {
        const existing = await one<{ id: string }>(tx, "SELECT id FROM contacts WHERE phone_e164 = $1", [phone]);
        if (existing) throw conflict("Contact with this phone already exists", { contact_id: existing.id });
        const c = await one<{ id: string }>(
          tx,
          `INSERT INTO contacts (brand_id, phone_e164, wa_id, name, email, locale, tags, source, attributes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [brandId, phone, phone.slice(1), body.name ?? null, body.email ?? null, body.locale ?? null, body.tags ?? [], body.source, body.attributes ?? {}],
        );
        const a = actorOf(p);
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "contact.created", targetType: "contact", targetId: c!.id });
        return c;
      });
      return reply.status(201).send(created);
    });

    r.get("/v1/brands/:brandId/contacts/:id", { schema: doc("contacts", "Contact with current consent", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "contacts.read");
      return db.brand(brandId, async (tx) => {
        const c = await one(tx, "SELECT * FROM contacts WHERE id = $1", [id]);
        if (!c) throw notFound("Contact");
        const consent = await many(tx, "SELECT channel, purpose, status, source, captured_at FROM contact_consent_current WHERE contact_id = $1", [id]);
        return { ...c, consent };
      });
    });

    r.patch("/v1/brands/:brandId/contacts/:id", { schema: doc("contacts", "Update a contact", { params: IdParams, body: ContactPatch }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(ContactPatch, req.body);
      const p = authorize(req, brandId, "contacts.write");
      return db.brand(brandId, async (tx) => {
        const c = await one(
          tx,
          `UPDATE contacts SET name = coalesce($2, name), email = coalesce($3, email), locale = coalesce($4, locale),
             tags = coalesce($5, tags), attributes = attributes || coalesce($6::jsonb, '{}'::jsonb) WHERE id = $1 RETURNING *`,
          [id, body.name ?? null, body.email ?? null, body.locale ?? null, body.tags ?? null, body.attributes ?? null],
        );
        if (!c) throw notFound("Contact");
        const a = actorOf(p);
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "contact.updated", targetType: "contact", targetId: id, metadata: { fields: Object.keys(body) } });
        return c;
      });
    });

    r.post("/v1/brands/:brandId/contacts/:id/consent", { schema: doc("contacts", "Record a consent event (append-only)", { params: IdParams, body: Consent }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Consent, req.body);
      const p = authorize(req, brandId, "consent.write");
      const a = actorOf(p);
      const out = await db.brand(brandId, async (tx) => {
        const c = await one<{ id: string; opted_out_at: Date | null }>(tx, "SELECT id, opted_out_at FROM contacts WHERE id = $1", [id]);
        if (!c) throw notFound("Contact");
        const ev = await one(
          tx,
          `INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [brandId, id, body.channel, body.purpose, body.status, body.source, { ...body.evidence, recorded_by: `${a.kind}:${a.id}` }],
        );
        // A fresh marketing opt-in on WhatsApp lifts a previous global opt-out.
        if (body.status === "granted" && body.channel === "whatsapp" && body.purpose === "marketing" && c.opted_out_at) {
          await tx.query("UPDATE contacts SET opted_out_at = NULL WHERE id = $1", [id]);
        }
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: `consent.${body.status}`, targetType: "contact", targetId: id, metadata: { channel: body.channel, purpose: body.purpose, source: body.source } });
        return ev;
      });
      return reply.status(201).send(out);
    });

    r.post("/v1/brands/:brandId/contacts/:id/opt-out", { schema: doc("contacts", "Global opt-out: stop all marketing on every channel", { params: IdParams, body: OptOut }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(OptOut, req.body ?? {});
      const p = authorize(req, brandId, "consent.write");
      const a = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const c = await one<{ id: string }>(tx, "UPDATE contacts SET opted_out_at = coalesce(opted_out_at, now()) WHERE id = $1 RETURNING id", [id]);
        if (!c) throw notFound("Contact");
        for (const channel of ["whatsapp", "email", "sms", "messenger", "instagram"]) {
          await tx.query(
            `INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence) VALUES ($1,$2,$3,'marketing','revoked',$4,$5)`,
            [brandId, id, channel, body.requested_via, { reason: body.reason ?? null, recorded_by: `${a.kind}:${a.id}` }],
          );
        }
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "consent.opt_out", targetType: "contact", targetId: id, metadata: { source: body.requested_via } });
        return { opted_out: true };
      });
    });
  });
}
