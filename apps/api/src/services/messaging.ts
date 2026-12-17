import { decideOutbound, windowExpiresAt, type OutboundDecision, type OutboundFacts, type TemplateCategory, type TemplateStatus } from "@mikxx/core";
import { audit, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, notFound } from "../errors.ts";
import { GraphApiError } from "../integrations/meta/gateway.ts";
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
  const defaults = await platformSetting<{ marketing_per_contact_per_week?: number }>(tx, "default_rate_limits", {});
  const brandCap = Number((brand.settings?.marketing_per_contact_per_week as number | undefined) ?? NaN);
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
    // A brand may lower the platform cap, never raise it.
    limits: { marketingPerContactPerWeek: Math.min(defaults.marketing_per_contact_per_week ?? 2, Number.isFinite(brandCap) ? brandCap : Infinity) },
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
  if (req.kind === "session" && !req.text?.trim()) throw badRequest("text is required for a session message");
  if (req.kind === "template" && !req.template?.templateId) throw badRequest("template.templateId is required");
  if (req.text && req.text.length > 4096) throw badRequest("text exceeds WhatsApp's 4096 character limit");

  const result = await deps.db.brand(brandId, async (tx) => {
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
        ? { text: req.text }
        : { template: template!.name, language: template!.language, components: req.template!.components ?? [] };
    const status = decision.allow ? "queued" : "blocked";
    const msg = await one<{ id: string }>(
      tx,
      `INSERT INTO messages (brand_id, conversation_id, contact_id, direction, kind, purpose, body, template_id, status,
          policy_decision, sent_by_kind, sent_by_id, campaign_id)
       VALUES ($1,$2,$3,'outbound',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [
        brandId, conversationId, contact.id, req.kind === "session" ? "text" : "template", req.purpose, body,
        template?.id ?? null, status, decision, req.sentBy.kind, req.sentBy.id ?? null, req.campaignId ?? null,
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
  });

  if (result.decision.allow) {
    await deps.queue.enqueue("outbound", "deliver", { brandId, messageId: result.messageId }, { jobId: `msg-${result.messageId}` });
  }
  return result;
}

export interface DeliveryOutcome {
  status: "sent" | "dry_run" | "blocked" | "failed" | "skipped";
  waMessageId?: string;
  error?: string;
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
          : { type: "text", text: String(m.body.text ?? "") },
    });
    await deps.db.brand(brandId, async (tx) => {
      await tx.query("UPDATE messages SET status = 'sent', wa_message_id = $2, error = NULL WHERE id = $1 AND status = 'queued'", [messageId, sent.messageId]);
      await audit(tx, { brandId, actorKind: "system", action: "message.sent", targetType: "message", targetId: messageId });
    });
    return { status: "sent", waMessageId: sent.messageId };
  } catch (e) {
    const retryable = e instanceof GraphApiError ? e.retryable : false;
    const error = e instanceof GraphApiError ? { message: e.message, code: e.graphCode, kind: e.kind, fbtrace_id: e.fbtraceId } : { message: (e as Error).message };
    await deps.db.brand(brandId, async (tx) => {
      if (retryable) await tx.query("UPDATE messages SET error = $2 WHERE id = $1", [messageId, error]);
      else {
        await tx.query("UPDATE messages SET status = 'failed', error = $2 WHERE id = $1", [messageId, error]);
        await audit(tx, { brandId, actorKind: "system", action: "message.failed", targetType: "message", targetId: messageId, metadata: error });
      }
    });
    if (retryable) throw e;
    return { status: "failed", error: error.message };
  }
}

async function campaignIsApproved(tx: Tx, campaignId: string): Promise<boolean> {
  const c = await one<{ status: string }>(tx, "SELECT status FROM campaigns WHERE id = $1", [campaignId]);
  return c !== null && ["approved", "running"].includes(c.status);
}

export { windowExpiresAt };
