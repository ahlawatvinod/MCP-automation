import { emitEvent } from "../engine/events.ts";
import type { FastifyInstance } from "fastify";
import { windowExpiresAt } from "@mikxx/core";
import { z } from "zod";
import { actorOf, authorize, type Principal } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { badRequest, conflict, notFound, policyDenied } from "../errors.ts";
import { BrandParams, IdParams, Paging, Uuid, doc, parse } from "../http.ts";
import { draftSupportReply } from "../services/inbound.ts";
import { sendMessage, type SendResult, type SenderKind } from "../services/messaging.ts";

const ConvQuery = Paging.extend({ status: z.enum(["open", "pending_human", "closed"]).optional() });
const Reply = z.object({ text: z.string().min(1).max(4096) });
const Handoff = z.object({ ai_enabled: z.boolean(), assign_to: Uuid.nullable().optional(), close: z.boolean().optional() });
const Send = z
  .object({
    contact_id: Uuid,
    kind: z.enum(["session", "template"]),
    purpose: z.enum(["marketing", "transactional", "support"]),
    text: z.string().min(1).max(4096).optional(),
    media: z
      .object({ type: z.enum(["image", "video", "document"]), link: z.string().url().max(2000), filename: z.string().max(240).optional() })
      .strict()
      .optional(),
    template_id: Uuid.optional(),
    components: z.array(z.unknown()).max(20).optional(),
  })
  .refine((b) => (b.kind === "session" ? !!b.text || !!b.media : !!b.template_id), { message: "session needs text or media; template needs template_id" });
const EscQuery = Paging.extend({ status: z.enum(["open", "assigned", "resolved"]).optional() });
const Resolve = z.object({ note: z.string().max(2000).optional(), resume_ai: z.boolean().default(false) });
const Draft = z.object({ conversation_id: Uuid });
const NewEscalation = z.object({
  conversation_id: Uuid.optional(),
  contact_id: Uuid.optional(),
  reason: z.string().min(1).max(60).optional(),
  kind: z.string().max(60).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  title: z.string().max(200).optional(),
  message: z.string().max(4000).optional(),
  external_ref: z.string().max(200).optional(),
  source: z.string().max(60).optional(),
});

/** Who is sending, as recorded on the message row. Service keys are treated as workflows. */
function sender(p: Principal): { kind: SenderKind; id: string } {
  const a = actorOf(p);
  if (a.kind === "api_key") return { kind: "workflow", id: `api_key:${a.id}` };
  return { kind: a.kind, id: a.id };
}

function denyIfBlocked(r: SendResult) {
  if (r.status === "blocked" && !r.decision.allow) {
    throw policyDenied(r.decision.code, r.decision.message, { message_id: r.messageId });
  }
}

export default async function conversationRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (r) => {
    r.addHook("preHandler", app.authenticate);

    r.get("/v1/brands/:brandId/conversations", { schema: doc("conversations", "List conversations", { params: BrandParams, query: ConvQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ConvQuery, req.query);
      authorize(req, brandId, "conversations.read");
      const items = await db.brand(brandId, (tx) =>
        many<{ last_inbound_at: Date | null }>(
          tx,
          `SELECT c.id, c.contact_id, c.status, c.ai_enabled, c.assigned_to, c.last_message_at, c.created_at,
                  ct.name AS contact_name, ct.phone_e164, ct.last_inbound_at
             FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
            WHERE ($1::text IS NULL OR c.status = $1)
            ORDER BY c.last_message_at DESC NULLS LAST LIMIT $2 OFFSET $3`,
          [q.status ?? null, q.limit, q.offset],
        ),
      );
      return { items: items.map((c) => ({ ...c, window_expires_at: windowExpiresAt(c.last_inbound_at) })) };
    });

    r.get("/v1/brands/:brandId/conversations/:id", { schema: doc("conversations", "Conversation with messages and service window", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "conversations.read");
      return db.brand(brandId, async (tx) => {
        const c = await one<{ last_inbound_at: Date | null }>(
          tx,
          `SELECT c.*, ct.name AS contact_name, ct.phone_e164, ct.last_inbound_at, ct.opted_out_at
             FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = $1`,
          [id],
        );
        if (!c) throw notFound("Conversation");
        const messages = await many(
          tx,
          `SELECT id, direction, kind, purpose, body, status, error, sent_by_kind, wa_message_id, created_at
             FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT 500`,
          [id],
        );
        const escalation = await one(tx, "SELECT * FROM escalations WHERE conversation_id = $1 AND status <> 'resolved' LIMIT 1", [id]);
        const expires = windowExpiresAt(c.last_inbound_at);
        return { ...c, window_expires_at: expires, window_open: !!expires && expires > deps.now(), messages, open_escalation: escalation };
      });
    });

    r.post("/v1/brands/:brandId/conversations/:id/reply", { schema: doc("conversations", "Reply in the 24h service window", { params: IdParams, body: Reply }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Reply, req.body);
      const p = authorize(req, brandId, "conversations.reply");
      const conv = await db.brand(brandId, (tx) => one<{ contact_id: string; status: string }>(tx, "SELECT contact_id, status FROM conversations WHERE id = $1", [id]));
      if (!conv) throw notFound("Conversation");
      const result = await sendMessage(deps, brandId, {
        contactId: conv.contact_id,
        conversationId: id,
        kind: "session",
        purpose: "support",
        text: body.text,
        sentBy: sender(p),
      });
      denyIfBlocked(result);
      return reply.status(202).send({ message_id: result.messageId, status: result.status, decision: result.decision });
    });

    r.post("/v1/brands/:brandId/conversations/:id/handoff", { schema: doc("conversations", "Toggle AI / assign a human", { params: IdParams, body: Handoff }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Handoff, req.body);
      const p = authorize(req, brandId, "conversations.reply");
      const a = actorOf(p);
      return db.brand(brandId, async (tx) => {
        if (body.assign_to) {
          const member = await one(tx, "SELECT 1 FROM brand_memberships WHERE brand_id = $1 AND user_id = $2", [brandId, body.assign_to]);
          if (!member) throw badRequest("assign_to must be a member of this brand");
        }
        const status = body.close ? "closed" : body.ai_enabled ? "open" : "pending_human";
        const c = await one(
          tx,
          `UPDATE conversations SET ai_enabled = $2, assigned_to = CASE WHEN $3::boolean THEN $4::uuid ELSE assigned_to END, status = $5
            WHERE id = $1 RETURNING id, status, ai_enabled, assigned_to`,
          [id, body.ai_enabled, body.assign_to !== undefined, body.assign_to ?? null, status],
        );
        if (!c) throw notFound("Conversation");
        if (body.assign_to) {
          await tx.query("UPDATE escalations SET status = 'assigned', assigned_to = $2 WHERE conversation_id = $1 AND status = 'open'", [id, body.assign_to]);
        }
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "conversation.handoff", targetType: "conversation", targetId: id, metadata: { ai_enabled: body.ai_enabled, assign_to: body.assign_to ?? null, status } });
        return c;
      });
    });

    r.post("/v1/brands/:brandId/messages/send", { schema: doc("messages", "Send a policy-checked WhatsApp message", { params: BrandParams, body: Send }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(Send, req.body);
      const p = authorize(req, brandId, "conversations.reply");
      const result = await sendMessage(deps, brandId, {
        contactId: body.contact_id,
        kind: body.kind,
        purpose: body.purpose,
        text: body.text,
        media: body.media,
        template: body.template_id ? { templateId: body.template_id, components: body.components } : undefined,
        sentBy: sender(p),
      });
      denyIfBlocked(result);
      return reply.status(202).send({ message_id: result.messageId, conversation_id: result.conversationId, status: result.status, decision: result.decision });
    });

    r.get("/v1/brands/:brandId/messages/:id", { schema: doc("messages", "Message and delivery status", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "conversations.read");
      const m = await db.brand(brandId, (tx) => one(tx, "SELECT * FROM messages WHERE id = $1", [id]));
      if (!m) throw notFound("Message");
      return m;
    });

    // Open an item in the human inbox: a conversation handoff, or a notice for admins (workflows, MCP).
    r.post("/v1/brands/:brandId/escalations", { schema: doc("conversations", "Open an escalation or inbox item for a person", { params: BrandParams, body: NewEscalation }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewEscalation, req.body);
      const p = authorize(req, brandId, "conversations.reply");
      const a = actorOf(p);
      const created = await db.brand(brandId, async (tx) => {
        if (body.conversation_id && !(await one(tx, "SELECT 1 FROM conversations WHERE id = $1", [body.conversation_id]))) throw notFound("Conversation");
        if (body.contact_id && !(await one(tx, "SELECT 1 FROM contacts WHERE id = $1", [body.contact_id]))) throw notFound("Contact");
        if (body.conversation_id) {
          const open = await one<{ id: string }>(tx, "SELECT id FROM escalations WHERE conversation_id = $1 AND status <> 'resolved' LIMIT 1", [body.conversation_id]);
          await tx.query("UPDATE conversations SET status = 'pending_human' WHERE id = $1", [body.conversation_id]);
          if (open) return { id: open.id, existing: true };
        }
        const reason = body.reason ?? body.kind ?? "admin_notice";
        const details = { title: body.title ?? null, message: body.message ?? null, contact_id: body.contact_id ?? null, external_ref: body.external_ref ?? null, source: body.source ?? `${a.kind}:${a.id}` };
        const e = await one<{ id: string }>(tx, "INSERT INTO escalations (brand_id, conversation_id, reason, priority, details) VALUES ($1,$2,$3,$4,$5) RETURNING id", [
          brandId, body.conversation_id ?? null, reason, body.priority, details,
        ]);
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "escalation.created", targetType: "escalation", targetId: e!.id, metadata: { reason, priority: body.priority } });
        if (body.conversation_id) await emitEvent(tx, brandId, "conversation.escalated", { conversation_id: body.conversation_id, escalation_id: e!.id, reason, priority: body.priority });
        return { id: e!.id, existing: false };
      });
      return reply.status(created.existing ? 200 : 201).send(created);
    });

    r.get("/v1/brands/:brandId/escalations", { schema: doc("conversations", "Human handoff queue", { params: BrandParams, query: EscQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(EscQuery, req.query);
      authorize(req, brandId, "conversations.read");
      const items = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT e.*, c.contact_id FROM escalations e LEFT JOIN conversations c ON c.id = e.conversation_id
            WHERE ($1::text IS NULL OR e.status = $1)
            ORDER BY CASE e.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, e.created_at
            LIMIT $2 OFFSET $3`,
          [q.status ?? null, q.limit, q.offset],
        ),
      );
      return { items };
    });

    r.post("/v1/brands/:brandId/escalations/:id/resolve", { schema: doc("conversations", "Resolve an escalation", { params: IdParams, body: Resolve }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Resolve, req.body ?? {});
      const p = authorize(req, brandId, "conversations.reply");
      const a = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const e = await one<{ id: string; status: string; conversation_id: string | null; details: Record<string, unknown> }>(
          tx,
          "SELECT id, status, conversation_id, details FROM escalations WHERE id = $1 FOR UPDATE",
          [id],
        );
        if (!e) throw notFound("Escalation");
        if (e.status === "resolved") throw conflict("Escalation already resolved");
        const updated = await one(
          tx,
          "UPDATE escalations SET status = 'resolved', resolved_at = now(), details = details || $2 WHERE id = $1 RETURNING *",
          [id, { resolution_note: body.note ?? null, resolved_by: `${a.kind}:${a.id}` }],
        );
        if (e.conversation_id) {
          await tx.query("UPDATE conversations SET status = 'open', ai_enabled = CASE WHEN $2 THEN true ELSE ai_enabled END WHERE id = $1", [e.conversation_id, body.resume_ai]);
        }
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "escalation.resolved", targetType: "escalation", targetId: id, metadata: { resume_ai: body.resume_ai } });
        if (e.conversation_id) {
          const conv = await one<{ contact_id: string }>(tx, "SELECT contact_id FROM conversations WHERE id = $1", [e.conversation_id]);
          await emitEvent(tx, brandId, "escalation.resolved", { escalation_id: id, conversation_id: e.conversation_id, contactId: conv?.contact_id ?? null });
        }
        return updated;
      });
    });

    r.post("/v1/brands/:brandId/support/draft-reply", { schema: doc("conversations", "Claude draft for a human agent (not sent)", { params: BrandParams, body: Draft }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(Draft, req.body);
      authorize(req, brandId, "conversations.read");
      const out = await draftSupportReply(deps, brandId, body.conversation_id);
      if (!out) throw notFound("Conversation");
      return out;
    });
  });
}
