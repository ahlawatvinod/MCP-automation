import { emitEvent } from "../engine/events.ts";
import { detectConsentKeyword, metaErrorHandling, postCheckModel, preCheckInbound, type EscalationReason } from "@mikxx/core";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps, SupportReplyInput } from "../deps.ts";
import { runBrandSupportAI } from "./ai-support.ts";
import { searchKb } from "./kb.ts";
import { ingestMetaLead } from "./leads.ts";
import { markFailed, sendMessage } from "./messaging.ts";
import { applyTemplateWebhook, TEMPLATE_FIELDS, type TemplateWebhookEvent } from "./whatsapp.ts";
import { handleComment, splitComment, type CommentEvent } from "./comments.ts";

/**
 * Meta webhook intake. The HTTP route splits a delivery into single events, stores each in
 * webhook_events (idempotent by event_key) and queues it. processWebhookEvent handles one
 * event inside the owning brand's RLS context.
 */
export type WebhookEvent =
  | {
      type: "message";
      phone_number_id: string;
      contact: { wa_id: string; name?: string };
      message: Record<string, unknown> & { id: string; from: string; timestamp?: string; type: string };
    }
  | {
      type: "status";
      phone_number_id: string;
      status: { id: string; status: string; timestamp?: string; recipient_id?: string; errors?: unknown[]; conversation?: unknown; pricing?: unknown };
    }
  | TemplateWebhookEvent
  | { type: "leadgen"; page_id: string; form_id?: string; leadgen_id: string; ad_id?: string }
  | CommentEvent;

export interface SplitEvent {
  key: string;
  kind: "whatsapp_phone" | "facebook_page" | "instagram_account" | "waba" | null;
  externalId: string | null;
  object: string;
  event: WebhookEvent | { type: "unsupported"; field?: string };
}

/** Splits a Meta webhook body into idempotent single events. */
export function splitWebhook(body: unknown): SplitEvent[] {
  const out: SplitEvent[] = [];
  const b = body as { object?: string; entry?: { id?: string; changes?: { field?: string; value?: Record<string, unknown> }[] }[] };
  const object = String(b?.object ?? "unknown");
  for (const entry of b?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      if (object === "whatsapp_business_account" && change.field === "messages") {
        const pnid = String((v.metadata as { phone_number_id?: string } | undefined)?.phone_number_id ?? "");
        const contacts = (v.contacts as { wa_id: string; profile?: { name?: string } }[] | undefined) ?? [];
        for (const m of (v.messages as Record<string, unknown>[] | undefined) ?? []) {
          const msg = m as Record<string, unknown> & { id: string; from: string; type: string; timestamp?: string };
          const c = contacts.find((x) => x.wa_id === msg.from) ?? { wa_id: msg.from };
          out.push({
            key: `wa:msg:${msg.id}`,
            kind: "whatsapp_phone",
            externalId: pnid,
            object,
            event: { type: "message", phone_number_id: pnid, contact: { wa_id: c.wa_id, name: "profile" in c ? c.profile?.name : undefined }, message: msg },
          });
        }
        for (const s of (v.statuses as { id: string; status: string; timestamp?: string }[] | undefined) ?? []) {
          out.push({ key: `wa:status:${s.id}:${s.status}`, kind: "whatsapp_phone", externalId: pnid, object, event: { type: "status", phone_number_id: pnid, status: s } });
        }
      } else if (object === "whatsapp_business_account" && (TEMPLATE_FIELDS as readonly string[]).includes(String(change.field))) {
        // Template status / category / quality: routed to the brand owning the WABA (entry.id).
        const wabaId = String(entry.id ?? "");
        const time = Number((entry as { time?: number }).time) || null;
        out.push({
          key: `wa:tmpl:${change.field}:${wabaId}:${hashish(JSON.stringify(v))}:${time ?? ""}`,
          kind: "waba",
          externalId: wabaId,
          object,
          event: { type: "template", field: change.field as TemplateWebhookEvent["field"], waba_id: wabaId, time, value: v },
        });
      } else if (object === "page" && change.field === "leadgen") {
        const pageId = String(v.page_id ?? entry.id ?? "");
        const leadgenId = String(v.leadgen_id ?? "");
        if (!leadgenId) continue;
        out.push({
          key: `lead:${leadgenId}`,
          kind: "facebook_page",
          externalId: pageId,
          object,
          event: { type: "leadgen", page_id: pageId, form_id: v.form_id ? String(v.form_id) : undefined, leadgen_id: leadgenId, ad_id: v.ad_id ? String(v.ad_id) : undefined },
        });
      } else if (splitComment(object, entry, change)) {
        out.push(splitComment(object, entry, change)!); // page feed / IG comments: services/comments.ts
      } else {
        // Stored for audit; not processed (e.g. account_update, template status, IG messaging).
        // Template status updates are pulled by /templates/sync; the raw event is kept for traceability.
        out.push({ key: `other:${object}:${change.field}:${hashish(JSON.stringify(v))}`, kind: null, externalId: null, object, event: { type: "unsupported", field: change.field } });
      }
    }
  }
  return out;
}

function hashish(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

/** Stores events (platform context) and returns ids of new events with a resolved brand. */
export async function recordWebhookEvents(deps: Deps, events: SplitEvent[]): Promise<{ id: number; brandId: string | null; duplicate: boolean }[]> {
  return deps.db.platform(async (tx) => {
    const out: { id: number; brandId: string | null; duplicate: boolean }[] = [];
    for (const e of events) {
      const brandId =
        e.kind && e.externalId
          ? ((await one<{ b: string | null }>(tx, "SELECT resolve_channel_brand($1, $2) AS b", [e.kind, e.externalId]))?.b ?? null)
          : null;
      const ins = await one<{ id: number }>(
        tx,
        `INSERT INTO webhook_events (provider, event_key, brand_id, object, payload, error)
         VALUES ('meta', $1, $2, $3, $4, $5) ON CONFLICT (event_key) DO NOTHING RETURNING id`,
        [e.key, brandId, e.object, e.event, brandId || e.event.type === "unsupported" ? null : "unknown_channel"],
      );
      if (!ins) {
        out.push({ id: 0, brandId, duplicate: true });
        continue;
      }
      if (e.event.type === "unsupported" || !brandId) {
        await tx.query("UPDATE webhook_events SET processed_at = now() WHERE id = $1", [ins.id]);
      }
      out.push({ id: ins.id, brandId, duplicate: false });
    }
    return out;
  });
}

export interface ProcessOutcome {
  eventId: number;
  handled: string;
  escalationId?: string;
  replyMessageId?: string;
}

/** Worker/test entry: processes one stored event. Safe to call twice (no-op when done). */
export async function processWebhookEvent(deps: Deps, eventId: number): Promise<ProcessOutcome> {
  const row = await deps.db.platform((tx) =>
    one<{ id: number; brand_id: string | null; payload: WebhookEvent; processed_at: Date | null; received_at: Date }>(
      tx,
      "SELECT id, brand_id, payload, processed_at, received_at FROM webhook_events WHERE id = $1",
      [eventId],
    ),
  );
  if (!row || row.processed_at || !row.brand_id) return { eventId, handled: "skipped" };
  try {
    const outcome = await handleEvent(deps, row.brand_id, row.payload, row.received_at);
    await deps.db.platform((tx) => tx.query("UPDATE webhook_events SET processed_at = now(), error = NULL WHERE id = $1", [eventId]));
    return { eventId, ...outcome };
  } catch (e) {
    await deps.db.platform((tx) => tx.query("UPDATE webhook_events SET error = $2 WHERE id = $1", [eventId, (e as Error).message.slice(0, 1000)]));
    throw e;
  }
}

async function handleEvent(deps: Deps, brandId: string, ev: WebhookEvent, receivedAt: Date): Promise<Omit<ProcessOutcome, "eventId">> {
  if (ev.type === "status") return handleStatus(deps, brandId, ev, receivedAt);
  if (ev.type === "template") return applyTemplateWebhook(deps, brandId, ev);
  if (ev.type === "leadgen") return handleLead(deps, brandId, ev);
  if (ev.type === "message") return handleInboundMessage(deps, brandId, ev);
  if (ev.type === "comment") return handleComment(deps, brandId, ev);
  return { handled: "unsupported" };
}

const STATUS_RANK: Record<string, number> = { queued: 0, dry_run: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** A status may beat our own write of wa_message_id after the send; retry this long, then give up. */
const STATUS_WAIT_MS = 10 * 60_000;

async function handleStatus(deps: Deps, brandId: string, ev: Extract<WebhookEvent, { type: "status" }>, receivedAt: Date) {
  const s = ev.status;
  const next = s.status;
  if (!(next in STATUS_RANK)) return { handled: "status_ignored" };
  const ts = Number(s.timestamp) * 1000;
  const at = Number.isFinite(ts) && ts > 0 ? new Date(ts) : deps.now();
  const applied = await deps.db.brand(brandId, async (tx) => {
    const m = await one<{ id: string; status: string; delivery: Record<string, unknown> | null }>(
      tx,
      "SELECT id, status, delivery FROM messages WHERE wa_message_id = $1 FOR UPDATE",
      [s.id],
    );
    if (!m) return "missing" as const;
    // Conversation and pricing facts (origin, expiry, billable, category) whenever Meta sends them.
    if (s.conversation || s.pricing) {
      await tx.query("UPDATE messages SET delivery = $2 WHERE id = $1", [
        m.id, { ...(m.delivery ?? {}), ...(s.conversation ? { conversation: s.conversation } : {}), ...(s.pricing ? { pricing: s.pricing } : {}) },
      ]);
    }
    // Statuses arrive out of order: only move forward; "failed" wins over anything but itself.
    if (m.status === "failed" || (next !== "failed" && (STATUS_RANK[m.status] ?? 0) >= STATUS_RANK[next]!)) return "stale" as const;
    if (next === "failed") {
      const errors = (s.errors ?? []) as { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
      const first = errors[0] ?? {};
      const handling = metaErrorHandling(typeof first.code === "number" ? first.code : null);
      await markFailed(
        tx, deps, brandId, m.id,
        {
          code: first.code ?? null,
          title: first.title ?? null,
          details: first.error_data?.details ?? first.message ?? null,
          errors,
          reason: handling.reason,
          ...(handling.action === "fail" && handling.needsTemplate ? { needs_template: true } : {}),
          // Rate-limit failures after Meta accepted the message are not re-sent automatically.
          ...(handling.action === "retry" ? { retryable: true } : {}),
        },
        handling.action === "fail" && handling.marketingOptOut === true,
        at,
      );
    } else {
      await tx.query("UPDATE messages SET status = $2, status_at = $3 WHERE id = $1", [m.id, next, at]);
      await tx.query("UPDATE campaign_recipients SET status = 'sent' WHERE message_id = $1 AND status = 'queued'", [m.id]);
    }
    return "applied" as const;
  });
  if (applied === "missing") {
    if (deps.now().getTime() - new Date(receivedAt).getTime() < STATUS_WAIT_MS) throw new Error("Status for a message not recorded yet; retrying");
    return { handled: "status_unknown_message" };
  }
  return { handled: applied === "stale" ? `status_${next}_stale` : `status_${next}` };
}

async function handleLead(deps: Deps, brandId: string, ev: Extract<WebhookEvent, { type: "leadgen" }>) {
  const r = await ingestMetaLead(deps, brandId, { leadgenId: ev.leadgen_id, formId: ev.form_id ?? "", pageId: ev.page_id });
  // The API already stored the lead (lead.created fires from createLead); MX-033 sees lead_id and skips re-creating it.
  if (r.created) await deps.db.brand(brandId, (tx) => emitEvent(tx, brandId, "leadgen.received", { lead_id: r.lead_id, leadgen_id: ev.leadgen_id, form_id: ev.form_id ?? null, page_id: ev.page_id, ad_id: ev.ad_id ?? null, fields: {} }));
  return { handled: r.created ? "leadgen_created" : "leadgen_duplicate" };
}

function messageText(m: Record<string, unknown>): string | null {
  const t = m.type;
  if (t === "text") return String((m.text as { body?: string })?.body ?? "");
  if (t === "button") return String((m.button as { text?: string })?.text ?? "");
  if (t === "interactive") {
    const i = m.interactive as { button_reply?: { title?: string }; list_reply?: { title?: string } } | undefined;
    return i?.button_reply?.title ?? i?.list_reply?.title ?? null;
  }
  return null;
}

const KINDS = new Set(["text", "image", "document", "audio", "video", "interactive", "reaction", "location", "system"]);
/** Stored kind for Meta message types outside the column's set (raw payload is kept in body). */
const KIND_ALIASES: Record<string, string> = { sticker: "image", button: "interactive" };

async function handleInboundMessage(deps: Deps, brandId: string, ev: Extract<WebhookEvent, { type: "message" }>) {
  const text = messageText(ev.message);
  // Meta's send time starts the 24h window; never later than our clock (skew must not extend it).
  const stamp = Number(ev.message.timestamp) * 1000;
  const sentAt = Number.isFinite(stamp) && stamp > 0 ? new Date(Math.min(stamp, deps.now().getTime())) : deps.now();

  const recorded = await deps.db.brand(brandId, async (tx) => {
    const phone = `+${ev.contact.wa_id.replace(/^\+/, "")}`;
    let contact = await one<{ id: string; opted_out_at: Date | null }>(tx, "SELECT id, opted_out_at FROM contacts WHERE wa_id = $1 OR phone_e164 = $2 LIMIT 1", [ev.contact.wa_id, phone]);
    if (!contact) {
      contact = await one(tx, "INSERT INTO contacts (brand_id, phone_e164, wa_id, name, source) VALUES ($1,$2,$3,$4,'whatsapp') RETURNING id, opted_out_at", [
        brandId, /^\+[1-9]\d{6,14}$/.test(phone) ? phone : null, ev.contact.wa_id, ev.contact.name ?? null,
      ]);
    }
    await tx.query(
      `UPDATE contacts SET wa_id = coalesce(wa_id, $2), name = coalesce(name, $3),
         last_inbound_at = GREATEST(coalesce(last_inbound_at, $4), $4) WHERE id = $1`,
      [contact!.id, ev.contact.wa_id, ev.contact.name ?? null, sentAt],
    );
    let conv = await one<{ id: string; status: string; ai_enabled: boolean }>(
      tx,
      "SELECT id, status, ai_enabled FROM conversations WHERE contact_id = $1 AND channel = 'whatsapp' AND status <> 'closed' ORDER BY created_at DESC LIMIT 1",
      [contact!.id],
    );
    if (!conv) {
      conv = await one(tx, "INSERT INTO conversations (brand_id, contact_id) VALUES ($1,$2) RETURNING id, status, ai_enabled", [brandId, contact!.id]);
    }
    // Out-of-order delivery must not move the conversation's clock backwards.
    await tx.query("UPDATE conversations SET last_message_at = GREATEST(coalesce(last_message_at, $2), $2) WHERE id = $1", [conv!.id, sentAt]);
    const ins = await one<{ id: string }>(
      tx,
      `INSERT INTO messages (brand_id, conversation_id, contact_id, direction, kind, body, wa_message_id, status, created_at)
       VALUES ($1,$2,$3,'inbound',$4,$5,$6,'received',$7) ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
      [brandId, conv!.id, contact!.id, KINDS.has(ev.message.type) ? ev.message.type : (KIND_ALIASES[ev.message.type] ?? "text"), ev.message, ev.message.id, sentAt],
    );
    if (!ins) return { duplicate: true as const };

    // Click-to-WhatsApp ads: keep the first ad referral on the contact (source attribution).
    const referral = (ev.message as { referral?: Record<string, unknown> }).referral;
    if (referral && typeof referral === "object") {
      await tx.query(
        "UPDATE contacts SET attributes = attributes || jsonb_build_object('first_referral', $2::jsonb) WHERE id = $1 AND NOT attributes ? 'first_referral'",
        [contact!.id, { ...referral, received_at: sentAt }],
      );
    }

    // Brand-configured extra keywords on top of the built-in lists: the versioned consent policy
    // (settings.consent.current.opt_out_keywords, setup wizard) or flat extra_*_keywords lists.
    const brandRow = await one<{ settings: Record<string, unknown> }>(tx, "SELECT settings FROM brands WHERE id = $1", [brandId]);
    const cs = (brandRow?.settings?.consent ?? {}) as { current?: { opt_out_keywords?: unknown }; extra_opt_out_keywords?: unknown; extra_opt_in_keywords?: unknown };
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
    const keyword = detectConsentKeyword(text, {
      optOut: [...list(cs.current?.opt_out_keywords), ...list(cs.extra_opt_out_keywords)],
      optIn: list(cs.extra_opt_in_keywords),
    });
    if (keyword) {
      // Stamped with the message's own time, so a late-delivered STOP/START cannot override a newer choice.
      const newer = await one<{ id: number }>(
        tx,
        "SELECT id FROM consent_events WHERE contact_id = $1 AND channel = 'whatsapp' AND purpose = 'marketing' AND captured_at > $2 LIMIT 1",
        [contact!.id, sentAt],
      );
      await tx.query(
        `INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence, captured_at)
         VALUES ($1,$2,'whatsapp','marketing',$3,'whatsapp_keyword',$4,$5)`,
        [brandId, contact!.id, keyword === "opt_out" ? "revoked" : "granted", { message_id: ev.message.id, text, received_at: sentAt, superseded: Boolean(newer) }, sentAt],
      );
      if (!newer) await tx.query("UPDATE contacts SET opted_out_at = $2 WHERE id = $1", [contact!.id, keyword === "opt_out" ? sentAt : null]);
      await audit(tx, { brandId, actorKind: "webhook", action: keyword === "opt_out" ? "consent.opt_out" : "consent.opt_in", targetType: "contact", targetId: contact!.id, metadata: { source: "whatsapp_keyword", superseded: Boolean(newer) } });
    }
    return { duplicate: false as const, contactId: contact!.id, conversation: conv!, messageId: ins.id, keyword, optedOut: keyword === "opt_out" || (keyword !== "opt_in" && contact!.opted_out_at !== null) };
  });

  if (recorded.duplicate) return { handled: "duplicate" };
  let outcome: { handled: string } & Record<string, unknown>;
  if (recorded.keyword) outcome = { handled: `consent_${recorded.keyword}` };
  // Reactions and system notices (e.g. number changed) are stored; nobody needs to answer them.
  else if (ev.message.type === "reaction") outcome = { handled: "reaction_recorded" };
  else if (ev.message.type === "system") outcome = { handled: "system_recorded" };
  else if (recorded.conversation.status === "pending_human" || !recorded.conversation.ai_enabled) outcome = { handled: "message_for_human" };
  else if (!text?.trim()) outcome = await escalate(deps, brandId, recorded.conversation.id, "customer_requested_human", "normal", { note: "Non-text message", type: ev.message.type }, "message_media");
  else outcome = await runSupport(deps, brandId, recorded.contactId, recorded.conversation.id, text, recorded.messageId);

  // Workflow engine: the built-in pipeline above already handled consent keywords and AI
  // support; workflows see what it did (handled_by) so they never reply or record twice.
  await deps.db.brand(brandId, async (tx) => {
    // A reply within 7 days of a campaign message counts as a campaign reply (MX-090).
    const camp = await one<{ campaign_id: string }>(
      tx,
      `SELECT r.campaign_id FROM campaign_recipients r JOIN messages m ON m.id = r.message_id
        WHERE r.contact_id = $1 AND r.status = 'sent' AND m.created_at > $2 ORDER BY m.created_at DESC LIMIT 1`,
      [recorded.contactId, new Date(deps.now().getTime() - 7 * 86400_000)],
    );
    if (camp) await emitEvent(tx, brandId, "campaign.replied", { contactId: recorded.contactId, campaign_id: camp.campaign_id, conversation_id: recorded.conversation.id });
    await emitEvent(tx, brandId, "message.inbound", {
      conversation_id: recorded.conversation.id,
      contactId: recorded.contactId,
      message_id: recorded.messageId,
      text: (text ?? "").slice(0, 500),
      handled_by: outcome.handled,
      consent_recorded: Boolean(recorded.keyword),
      referral: (ev.message as { referral?: unknown }).referral ?? null,
    });
  });
  return outcome;
}

async function escalate(
  deps: Deps,
  brandId: string,
  conversationId: string,
  reason: EscalationReason,
  priority: "low" | "normal" | "high" | "urgent",
  details: Record<string, unknown>,
  handled = `escalated_${reason}`,
) {
  const id = await deps.db.brand(brandId, async (tx) => {
    // One open escalation per conversation.
    const open = await one<{ id: string }>(tx, "SELECT id FROM escalations WHERE conversation_id = $1 AND status <> 'resolved' LIMIT 1", [conversationId]);
    await tx.query("UPDATE conversations SET status = 'pending_human' WHERE id = $1", [conversationId]);
    if (open) return open.id;
    const e = await one<{ id: string }>(tx, "INSERT INTO escalations (brand_id, conversation_id, reason, priority, details) VALUES ($1,$2,$3,$4,$5) RETURNING id", [
      brandId, conversationId, reason, priority, details,
    ]);
    await audit(tx, { brandId, actorKind: "system", action: "conversation.escalated", targetType: "conversation", targetId: conversationId, metadata: { reason, priority } });
    await emitEvent(tx, brandId, "conversation.escalated", { conversation_id: conversationId, escalation_id: e!.id, reason, priority });
    return e!.id;
  });
  return { handled, escalationId: id };
}

/**
 * AI support: hard triggers -> knowledge -> Claude (brand settings, budget, breaker, key:
 * services/ai-support.ts) -> confidence check -> policy-checked send.
 */
export async function runSupport(deps: Deps, brandId: string, contactId: string, conversationId: string, text: string, messageId?: string) {
  const pre = preCheckInbound(text);
  if (pre.escalate) return escalate(deps, brandId, conversationId, pre.reason!, pre.priority!, { trigger: "pre_check" });

  const ctx = await loadSupportContext(deps, brandId, conversationId, text);
  const ai = await runBrandSupportAI(deps, brandId, ctx.input, { purpose: "support_reply", conversationId, messageId });
  if (ai.kind === "handoff") return escalate(deps, brandId, conversationId, ai.reason, "normal", ai.details);
  const reply = ai.reply;

  const post = postCheckModel(reply, ai.minConfidence, ctx.failures);
  if (post.escalate || !reply.reply) {
    return escalate(deps, brandId, conversationId, post.reason ?? "model_flagged", post.priority ?? "normal", { intent: reply.intent, confidence: reply.confidence });
  }

  const sent = await sendMessage(deps, brandId, {
    contactId,
    conversationId,
    kind: "session",
    purpose: "support",
    text: reply.reply,
    sentBy: { kind: "ai", id: ai.model },
  });
  await deps.db.brand(brandId, (tx) =>
    audit(tx, { brandId, actorKind: "system", actorId: "ai", action: "support.ai_reply", targetType: "message", targetId: sent.messageId, metadata: { intent: reply.intent, confidence: reply.confidence, cited: reply.cited_doc_ids, model: ai.model, usage_id: ai.usageId } }),
  );
  if (sent.status === "blocked") {
    const code = sent.decision.allow ? "" : sent.decision.code;
    return { ...(await escalate(deps, brandId, conversationId, "policy_blocked", "normal", { code })), replyMessageId: sent.messageId };
  }
  return { handled: "ai_replied", replyMessageId: sent.messageId };
}

async function loadSupportContext(deps: Deps, brandId: string, conversationId: string, query: string) {
  return deps.db.brand(brandId, async (tx) => {
    const brand = (await one<{ name: string; default_locale: string; settings: Record<string, unknown> }>(tx, "SELECT name, default_locale, settings FROM brands WHERE id = $1", [brandId]))!;
    const knowledge = query.trim() ? await searchKb(tx, query, 5) : [];
    const history = await conversationHistory(tx, conversationId);
    const failures = await recentAiFailures(tx, conversationId);
    const input: SupportReplyInput = {
      brandName: brand.name,
      brandVoice: typeof brand.settings?.brand_voice === "string" ? (brand.settings.brand_voice as string) : undefined,
      locale: brand.default_locale,
      history,
      knowledge: knowledge.map((k) => ({ id: k.document_id, title: k.title, content: k.content })),
    };
    return { input, failures };
  });
}

/**
 * Drafts a reply for a human agent: same knowledge + guardrails as the automatic path, never sent.
 * Returns the escalation verdict so the agent sees why the AI would not have answered on its own.
 */
export async function draftSupportReply(deps: Deps, brandId: string, conversationId: string) {
  const last = await deps.db.brand(brandId, async (tx) => {
    const c = await one<{ id: string }>(tx, "SELECT id FROM conversations WHERE id = $1", [conversationId]);
    if (!c) return null;
    const m = await one<{ body: Record<string, unknown> }>(
      tx,
      "SELECT body FROM messages WHERE conversation_id = $1 AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1",
      [conversationId],
    );
    return { text: m ? (messageText(m.body) ?? "") : "" };
  });
  if (!last) return null;
  if (!deps.ai.available) return { available: false as const, draft: null, reason: "ai_unavailable" };
  const ctx = await loadSupportContext(deps, brandId, conversationId, last.text);
  const ai = await runBrandSupportAI(deps, brandId, ctx.input, { purpose: "support_draft", conversationId });
  if (ai.kind === "handoff") return { available: false as const, draft: null, reason: ai.reason };
  const reply = ai.reply;
  const pre = last.text ? preCheckInbound(last.text) : { escalate: false };
  const post = postCheckModel(reply, ai.minConfidence, ctx.failures);
  return {
    available: true as const,
    draft: reply.reply,
    intent: reply.intent,
    confidence: reply.confidence,
    cited_doc_ids: reply.cited_doc_ids,
    would_escalate: pre.escalate || post.escalate,
    escalation_reason: (pre.escalate ? (pre as { reason?: string }).reason : post.reason) ?? null,
  };
}

async function conversationHistory(tx: Tx, conversationId: string) {
  const rows = await many<{ direction: string; body: Record<string, unknown>; kind: string }>(
    tx,
    `SELECT direction, body, kind FROM (SELECT direction, body, kind, created_at FROM messages
       WHERE conversation_id = $1 AND status NOT IN ('blocked') ORDER BY created_at DESC LIMIT 12) t ORDER BY created_at`,
    [conversationId],
  );
  return rows
    .map((r) => ({
      role: (r.direction === "inbound" ? "customer" : "business") as "customer" | "business",
      text: r.direction === "inbound" ? (messageText(r.body) ?? `[${r.kind}]`) : String(r.body.text ?? (r.body.template ? `[template ${r.body.template}]` : "")),
    }))
    .filter((m) => m.text);
}

async function recentAiFailures(tx: Tx, conversationId: string): Promise<number> {
  const r = await one<{ n: number }>(
    tx,
    `SELECT count(*)::int AS n FROM escalations WHERE conversation_id = $1 AND reason IN ('low_confidence','model_flagged','ai_unavailable')
       AND created_at > now() - interval '24 hours'`,
    [conversationId],
  );
  return r?.n ?? 0;
}
