import { decideOutbound, metaErrorHandling, windowExpiresAt, type OutboundDecision, type OutboundFacts, type TemplateCategory, type TemplateStatus } from "@mikxx/core";
import { emitEvent } from "../engine/events.ts";
import { audit, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, notFound } from "../errors.ts";
import { GraphApiError } from "../integrations/meta/gateway.ts";
import { marketingCap } from "./campaigns.ts";
import { channelCredentials, getChannel, getIntegration } from "./credentials.ts";

/**
 * Every WhatsApp message leaves through here. sendMessage records the message and the
 * policy decision; deliverMessage (worker) re-checks the policy at delivery time and then
 * calls Meta, or records a dry run. Nothing reaches Meta without passing decideOutbound twice.
 */
export type SenderKind = "ai" | "user" | "workflow" | "mcp" | "campaign" | "system";

export interface SendRequest {
  contactId: string;
  kind: "session" | "template";
  purpose: "marketing" | "transactional" | "support";
  text?: string;
  /** Session media message (image, video or document by public HTTPS link); text becomes the caption. */
  media?: { type: "image" | "video" | "document"; link: string; filename?: string };
  template?: { templateId: string; components?: unknown[] };
  sentBy: { kind: SenderKind; id?: string };
  campaignId?: string;
  isBulk?: boolean;
  campaignApproved?: boolean;
  conversationId?: string;
}

export interface SendResult {
  messageId: string;
  conversationId: string;
  status: "queued" | "blocked";
  decision: OutboundDecision;
}

interface ContactRow {
  id: string;
  phone_e164: string | null;
  opted_out_at: Date | null;
  last_inbound_at: Date | null;
}
interface TemplateRow {
  id: string;
  name: string;
  language: string;
  category: TemplateCategory;
  status: TemplateStatus;
}

/** Gathers the facts decideOutbound needs, all inside the brand's RLS context. */
export async function loadOutboundFacts(
  tx: Tx,
  deps: Deps,
  brandId: string,
  contact: ContactRow,
  req: Pick<SendRequest, "kind" | "purpose" | "isBulk" | "campaignApproved">,
  template: TemplateRow | null,
): Promise<OutboundFacts> {
  const brand = await one<{ status: "active" | "suspended" | "archived"; settings: Record<string, unknown> }>(tx, "SELECT status, settings FROM brands WHERE id = $1", [brandId]);
  if (!brand) throw notFound("Brand");
  const integration = await getIntegration(tx, "whatsapp");
  const phone = await getChannel(tx, "whatsapp_phone");
  const consent = await one<{ status: "granted" | "revoked" }>(
    tx,
    "SELECT status FROM contact_consent_current WHERE contact_id = $1 AND channel = 'whatsapp' AND purpose = 'marketing'",
    [contact.id],
  );
  const sent = await one<{ n: number }>(
    tx,
    `SELECT count(*)::int AS n FROM messages WHERE contact_id = $1 AND direction = 'outbound' AND purpose = 'marketing'
       AND status IN ('queued','sent','delivered','read','dry_run') AND created_at > $2`,
    [contact.id, new Date(deps.now().getTime() - 7 * 86400_000)],
  );
  const cap = await marketingCap(tx, brandId);
  return {
    now: deps.now(),
    kind: req.kind,
    purpose: req.purpose,
    contact: {
      phoneE164: contact.phone_e164,
      optedOutAt: contact.opted_out_at,
      lastInboundAt: contact.last_inbound_at,
      marketingConsent: consent?.status ?? "none",
      marketingSentLast7d: sent?.n ?? 0,
    },
    template: template ? { status: template.status, category: template.category } : undefined,
    brand: { status: brand.status, integrationState: integration.activation_state },
    platform: {
      liveMode: (await platformSetting(tx, "live_mode", false)) === true,
      outboundPaused: (await platformSetting(tx, "outbound_paused", false)) === true,
    },
    // A brand may lower the platform cap, never raise it (campaigns.marketingCap).
    limits: { marketingPerContactPerWeek: cap },
    testRecipients: phone?.test_recipients ?? [],
    isBulk: req.isBulk,
    campaignApproved: req.campaignApproved,
  };
}

async function openConversation(tx: Tx, brandId: string, contactId: string, conversationId?: string): Promise<string> {
  if (conversationId) {
    const c = await one<{ id: string }>(tx, "SELECT id FROM conversations WHERE id = $1 AND contact_id = $2", [conversationId, contactId]);
    if (!c) throw notFound("Conversation");
    return c.id;
  }
  const existing = await one<{ id: string }>(
    tx,
    "SELECT id FROM conversations WHERE contact_id = $1 AND channel = 'whatsapp' AND status <> 'closed' ORDER BY created_at DESC LIMIT 1",
    [contactId],
  );
  if (existing) return existing.id;
  const created = await one<{ id: string }>(tx, "INSERT INTO conversations (brand_id, contact_id) VALUES ($1,$2) RETURNING id", [brandId, contactId]);
  return created!.id;
}

export async function sendMessage(deps: Deps, brandId: string, req: SendRequest): Promise<SendResult> {
  const result = await deps.db.brand(brandId, (tx) => recordOutbound(tx, deps, brandId, req));
  if (result.decision.allow) {
    await deps.queue.enqueue("outbound", "deliver", { brandId, messageId: result.messageId }, { jobId: `msg-${result.messageId}` });
  }
  return result;
}

/**
 * Records one outbound message and its policy decision inside the caller's brand transaction.
 * The caller enqueues delivery when the decision allows it (sendMessage, or an approval
 * executor such as the WhatsApp test send). `note` is merged into the stored policy decision.
 */
export async function recordOutbound(tx: Tx, deps: Deps, brandId: string, req: SendRequest, note: Record<string, unknown> = {}): Promise<SendResult> {
  if (req.kind === "session" && !req.text?.trim() && !req.media) throw badRequest("text or media is required for a session message");
  if (req.media) {
    if (req.kind !== "session") throw badRequest("media is only for session messages");
    let u: URL;
    try {
      u = new URL(req.media.link);
    } catch {
      throw badRequest("media.link must be a URL");
    }
    if (u.protocol !== "https:") throw badRequest("media.link must use https");
    if (req.text && req.text.length > 1024) throw badRequest("a media caption is limited to 1024 characters");
  }
  if (req.kind === "template" && !req.template?.templateId) throw badRequest("template.templateId is required");
  if (req.text && req.text.length > 4096) throw badRequest("text exceeds WhatsApp's 4096 character limit");
  const contact = await one<ContactRow>(tx, "SELECT id, phone_e164, opted_out_at, last_inbound_at FROM contacts WHERE id = $1", [req.contactId]);
  if (!contact) throw notFound("Contact");
  const template = req.template
    ? await one<TemplateRow>(tx, "SELECT id, name, language, category, status FROM message_templates WHERE id = $1", [req.template.templateId])
    : null;
  if (req.template && !template) throw notFound("Template");

  const facts = await loadOutboundFacts(tx, deps, brandId, contact, req, template);
  const decision = decideOutbound(facts);
  const conversationId = await openConversation(tx, brandId, contact.id, req.conversationId);
  const body =
    req.kind === "session"
      ? req.media
        ? { media: { type: req.media.type, link: req.media.link, ...(req.media.filename ? { filename: req.media.filename } : {}) }, ...(req.text ? { caption: req.text } : {}) }
        : { text: req.text }
      : { template: template!.name, language: template!.language, components: req.template!.components ?? [] };
  const status = decision.allow ? "queued" : "blocked";
  const msg = await one<{ id: string }>(
    tx,
    `INSERT INTO messages (brand_id, conversation_id, contact_id, direction, kind, purpose, body, template_id, status,
        policy_decision, sent_by_kind, sent_by_id, campaign_id)
     VALUES ($1,$2,$3,'outbound',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [
      brandId, conversationId, contact.id, req.kind === "session" ? (req.media ? req.media.type : "text") : "template", req.purpose, body,
      template?.id ?? null, status, { ...decision, ...note }, req.sentBy.kind, req.sentBy.id ?? null, req.campaignId ?? null,
    ],
  );
  await tx.query("UPDATE conversations SET last_message_at = now() WHERE id = $1", [conversationId]);
  await audit(tx, {
    brandId,
    actorKind: req.sentBy.kind === "user" ? "user" : req.sentBy.kind === "mcp" ? "mcp" : req.sentBy.kind === "workflow" ? "workflow" : "system",
    actorId: req.sentBy.id ?? req.sentBy.kind,
    action: decision.allow ? "message.queued" : "message.blocked",
    targetType: "message",
    targetId: msg!.id,
    metadata: { purpose: req.purpose, kind: req.kind, ...(decision.allow ? { mode: decision.mode } : { code: decision.code }) },
  });
  return { messageId: msg!.id, conversationId, status, decision } as SendResult;
}

export interface DeliveryOutcome {
  status: "sent" | "dry_run" | "blocked" | "failed" | "skipped";
  waMessageId?: string;
  error?: string;
}

/**
 * Meta answered with a rate limit (throughput 130429, pair rate limit 131056, spam rate limit
 * 131048, or a Graph rate-limit code). The message stays queued; the worker re-delays the job
 * by delayMs (and, for scope "phone", holds the brand's whole outbound lane that long) instead
 * of hammering Meta. After the code's attempt budget the message is marked failed.
 */
export class DeliveryBackoff extends Error {
  constructor(
    message: string,
    readonly delayMs: number,
    readonly scope: "phone" | "recipient",
    readonly attempt: number,
  ) {
    super(message);
    this.name = "DeliveryBackoff";
  }
}

/**
 * Worker step. Re-evaluates policy (consent or pause may have changed while queued), then
 * sends through Meta outside any DB transaction. Retryable Graph errors are re-thrown so the
 * queue retries; permanent ones mark the message failed.
 */
export async function deliverMessage(deps: Deps, data: { brandId: string; messageId: string }): Promise<DeliveryOutcome> {
  const { brandId, messageId } = data;
  const prep = await deps.db.brand(brandId, async (tx) => {
    const m = await one<{
      id: string; status: string; kind: string; purpose: "marketing" | "transactional" | "support"; body: Record<string, unknown>;
      template_id: string | null; contact_id: string; campaign_id: string | null; policy_decision: Record<string, unknown> | null;
    }>(tx, "SELECT * FROM messages WHERE id = $1 FOR UPDATE", [messageId]);
    if (!m) throw notFound("Message");
    if (m.status !== "queued") return { skip: true as const };
    const contact = await one<ContactRow>(tx, "SELECT id, phone_e164, opted_out_at, last_inbound_at FROM contacts WHERE id = $1", [m.contact_id]);
    const template = m.template_id
      ? await one<TemplateRow>(tx, "SELECT id, name, language, category, status FROM message_templates WHERE id = $1", [m.template_id])
      : null;
    const req = {
      kind: (m.kind === "template" ? "template" : "session") as "template" | "session",
      purpose: m.purpose,
      isBulk: m.campaign_id !== null,
      campaignApproved: m.campaign_id !== null ? await campaignIsApproved(tx, m.campaign_id) : undefined,
    };
    const facts = await loadOutboundFacts(tx, deps, brandId, contact!, req, template);
    // The earlier marketing count includes this queued message itself; exclude it.
    if (req.purpose === "marketing") facts.contact.marketingSentLast7d = Math.max(0, facts.contact.marketingSentLast7d - 1);
    const decision = decideOutbound(facts);
    if (!decision.allow) {
      await tx.query("UPDATE messages SET status = 'blocked', policy_decision = $2 WHERE id = $1", [messageId, { ...decision, stage: "delivery" }]);
      await tx.query("UPDATE campaign_recipients SET status = 'skipped', skip_reason = $2 WHERE message_id = $1 AND status = 'queued'", [messageId, decision.code]);
      await audit(tx, { brandId, actorKind: "system", action: "message.blocked_at_delivery", targetType: "message", targetId: messageId, metadata: { code: decision.code } });
      return { blocked: decision.code };
    }
    if (deps.config.OUTBOUND_TRANSPORT === "dry_run") {
      await tx.query("UPDATE messages SET status = 'dry_run' WHERE id = $1", [messageId]);
      await audit(tx, { brandId, actorKind: "system", action: "message.dry_run", targetType: "message", targetId: messageId });
      return { dryRun: true as const };
    }
    const phone = await getChannel(tx, "whatsapp_phone");
    if (!phone) throw new Error("No WhatsApp phone number channel configured for this brand");
    const creds = await channelCredentials(tx, deps, brandId, phone, "whatsapp");
    return { send: { creds, phoneNumberId: phone.external_id, to: contact!.phone_e164!, m, template } };
  });

  if ("skip" in prep) return { status: "skipped" };
  if ("blocked" in prep) return { status: "blocked", error: prep.blocked };
  if ("dryRun" in prep) return { status: "dry_run" };

  const { creds, phoneNumberId, to, m, template } = prep.send;
  try {
    const sent = await deps.meta.sendWhatsApp(creds, {
      phoneNumberId,
      to,
      message:
        m.kind === "template"
          ? { type: "template", name: template!.name, language: template!.language, components: (m.body.components as unknown[]) ?? [] }
          : m.kind === "image" || m.kind === "video" || m.kind === "document"
            ? {
                type: m.kind,
                link: String((m.body.media as { link?: string } | undefined)?.link ?? ""),
                ...(m.body.caption ? { caption: String(m.body.caption) } : {}),
                ...((m.body.media as { filename?: string } | undefined)?.filename ? { filename: String((m.body.media as { filename?: string }).filename) } : {}),
              }
            : { type: "text", text: String(m.body.text ?? "") },
    });
    await deps.db.brand(brandId, async (tx) => {
      await tx.query("UPDATE messages SET status = 'sent', wa_message_id = $2, error = NULL, status_at = $3 WHERE id = $1 AND status = 'queued'", [messageId, sent.messageId, deps.now()]);
      // Campaign recipients become 'sent' once Meta accepted the message (campaign.replied keys on it).
      await tx.query("UPDATE campaign_recipients SET status = 'sent' WHERE message_id = $1 AND status = 'queued'", [messageId]);
      await audit(tx, { brandId, actorKind: "system", action: "message.sent", targetType: "message", targetId: messageId });
    });
    return { status: "sent", waMessageId: sent.messageId };
  } catch (e) {
    const graph = e instanceof GraphApiError ? e : null;
    const error: Record<string, unknown> = graph
      ? { message: graph.message, code: graph.graphCode, subcode: graph.graphSubcode, kind: graph.kind, fbtrace_id: graph.fbtraceId }
      : { message: (e as Error).message };
    const prior = await deps.db.brand(brandId, (tx) => one<{ attempts: number }>(tx, "SELECT coalesce((error->>'attempts')::int, 0) AS attempts FROM messages WHERE id = $1", [messageId]));
    const attempt = prior?.attempts ?? 0;
    const handling = graph ? metaErrorHandling(graph.graphCode ?? (graph.kind === "rate_limit" ? 80007 : null), attempt) : null;
    // Rate limits back off (bounded); other retryable errors keep the queue's own retry.
    if (handling?.action === "retry" && attempt + 1 < handling.maxAttempts) {
      await deps.db.brand(brandId, (tx) =>
        tx.query("UPDATE messages SET error = $2 WHERE id = $1", [messageId, { ...error, attempts: attempt + 1, reason: handling.reason, retry_in_ms: handling.delayMs }]),
      );
      throw new DeliveryBackoff(`${error.message} (${handling.reason}; retry ${attempt + 1} in ${Math.round(handling.delayMs / 1000)}s)`, handling.delayMs, handling.scope, attempt + 1);
    }
    if (graph?.retryable && handling?.action !== "retry") {
      await deps.db.brand(brandId, (tx) => tx.query("UPDATE messages SET error = $2 WHERE id = $1", [messageId, error]));
      throw e;
    }
    const failure = handling?.action === "fail" ? handling : null;
    const recorded = {
      ...error,
      reason: handling?.reason ?? "send_failed",
      ...(handling?.action === "retry" ? { attempts: attempt + 1, gave_up: true } : {}),
      ...(failure?.needsTemplate ? { needs_template: true } : {}),
    };
    await deps.db.brand(brandId, (tx) => markFailed(tx, deps, brandId, messageId, recorded, failure?.marketingOptOut ?? false));
    return { status: "failed", error: String(error.message) };
  }
}

/**
 * Marks an outbound message failed (synchronous send error or failed status webhook): records
 * Meta's error, updates its campaign recipient, emits message.failed and, for 131050 (the
 * customer stopped marketing messages in WhatsApp), records a marketing revocation.
 */
export async function markFailed(
  tx: Tx,
  deps: Deps,
  brandId: string,
  messageId: string,
  error: Record<string, unknown>,
  marketingOptOut: boolean,
  at: Date = deps.now(),
): Promise<void> {
  const m = await one<{ contact_id: string }>(tx, "UPDATE messages SET status = 'failed', error = $2, status_at = $3 WHERE id = $1 RETURNING contact_id", [messageId, error, at]);
  if (!m) return;
  const code = error.code != null ? `meta_${String(error.code)}` : String(error.reason ?? "send_failed");
  await tx.query("UPDATE campaign_recipients SET status = 'failed', skip_reason = $2 WHERE message_id = $1 AND status IN ('queued','sent')", [messageId, code.slice(0, 200)]);
  if (marketingOptOut) {
    await tx.query(
      `INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence)
       VALUES ($1,$2,'whatsapp','marketing','revoked','meta_error_131050',$3)`,
      [brandId, m.contact_id, { message_id: messageId, code: error.code ?? 131050 }],
    );
    await audit(tx, { brandId, actorKind: "system", action: "consent.marketing_revoked_by_meta", targetType: "contact", targetId: m.contact_id, metadata: { message_id: messageId } });
  }
  await audit(tx, { brandId, actorKind: "system", action: "message.failed", targetType: "message", targetId: messageId, metadata: { code: error.code ?? null, reason: error.reason ?? null } });
  await emitEvent(tx, brandId, "message.failed", { message_id: messageId, errors: [{ code: error.code ?? null, title: error.title ?? error.reason ?? null, needs_template: error.needs_template === true }] });
}

async function campaignIsApproved(tx: Tx, campaignId: string): Promise<boolean> {
  const c = await one<{ status: string }>(tx, "SELECT status FROM campaigns WHERE id = $1", [campaignId]);
  // 'completed' only means every recipient was queued; its queued messages are still approved
  // sends. Paused or cancelled campaigns stop their queued messages at delivery.
  return c !== null && ["approved", "running", "completed"].includes(c.status);
}

export { windowExpiresAt };
