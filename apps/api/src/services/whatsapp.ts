import { toE164 } from "@mikxx/core";
import { emitEvent } from "../engine/events.ts";
import { audit, many, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { policyDenied } from "../errors.ts";
import type { ApprovalRow } from "./approvals.ts";
import { getChannel, getIntegration, type ChannelRow } from "./credentials.ts";
import { recordOutbound } from "./messaging.ts";

/**
 * Phase 17 WhatsApp pieces that sit beside the shared intake and sending paths:
 * template webhooks (status, category, quality), the approval-gated test send, and the
 * read-only status summary for the dashboard and setup wizard.
 */

// --- Template webhooks ------------------------------------------------------------------------

export const TEMPLATE_FIELDS = ["message_template_status_update", "template_category_update", "message_template_quality_update"] as const;

export interface TemplateWebhookEvent {
  type: "template";
  field: (typeof TEMPLATE_FIELDS)[number];
  waba_id: string;
  /** entry.time (seconds) when Meta sent it; used to ignore events older than our last sync. */
  time: number | null;
  value: Record<string, unknown>;
}

/** Meta template events -> stored status. FLAGGED is a quality warning, not a status change. */
const EVENT_STATUS: Record<string, string> = {
  APPROVED: "APPROVED",
  REINSTATED: "APPROVED",
  REJECTED: "REJECTED",
  PENDING: "PENDING",
  IN_APPEAL: "PENDING",
  PAUSED: "PAUSED",
  DISABLED: "DISABLED",
  PENDING_DELETION: "DISABLED",
  DELETED: "DISABLED",
  ARCHIVED: "DISABLED",
  LIMIT_EXCEEDED: "DISABLED",
};
const CATEGORIES = new Set(["MARKETING", "UTILITY", "AUTHENTICATION"]);

export async function applyTemplateWebhook(deps: Deps, brandId: string, ev: TemplateWebhookEvent): Promise<{ handled: string }> {
  const v = ev.value;
  const metaId = v.message_template_id != null ? String(v.message_template_id) : null;
  const name = typeof v.message_template_name === "string" ? v.message_template_name : null;
  const language = typeof v.message_template_language === "string" ? v.message_template_language : null;
  return deps.db.brand(brandId, async (tx) => {
    const t = await one<{ id: string; status: string; category: string; quality_rating: string | null; synced_at: Date | null }>(
      tx,
      `SELECT id, status, category, quality_rating, synced_at FROM message_templates
        WHERE ($1::text IS NOT NULL AND meta_template_id = $1) OR (name = $2 AND language = $3)
        ORDER BY (meta_template_id IS NOT DISTINCT FROM $1) DESC LIMIT 1 FOR UPDATE`,
      [metaId, name, language],
    );
    // Not created here: a manual sync (POST /templates/sync) imports templates made elsewhere.
    if (!t) return { handled: "template_unknown" };
    const at = ev.time ? new Date(ev.time * 1000) : null;
    if (at && t.synced_at && at.getTime() < t.synced_at.getTime()) return { handled: "template_stale" };
    const stamp = at ?? deps.now();

    if (ev.field === "message_template_status_update") {
      const event = String(v.event ?? "").toUpperCase();
      if (event === "FLAGGED") {
        await tx.query("UPDATE message_templates SET quality_rating = 'FLAGGED', synced_at = $2 WHERE id = $1", [t.id, stamp]);
        await audit(tx, { brandId, actorKind: "webhook", action: "template.flagged", targetType: "message_template", targetId: t.id, metadata: { reason: v.reason ?? null } });
        return { handled: "template_flagged" };
      }
      const next = EVENT_STATUS[event];
      if (!next) return { handled: "template_event_ignored" };
      await tx.query("UPDATE message_templates SET status = $2, synced_at = $3 WHERE id = $1", [t.id, next, stamp]);
      if (next === t.status) return { handled: `template_${next.toLowerCase()}` };
      await audit(tx, { brandId, actorKind: "webhook", action: "template.status_changed", targetType: "message_template", targetId: t.id, metadata: { status: next, previous: t.status, event, reason: v.reason ?? null } });
      await emitEvent(tx, brandId, "template.status_changed", { template_id: t.id, status: next, previous: t.status, reason: v.reason ?? null });
      await pauseCampaignsForTemplate(tx, brandId, t.id, next);
      return { handled: `template_${next.toLowerCase()}` };
    }

    if (ev.field === "template_category_update") {
      const category = String(v.new_category ?? "").toUpperCase();
      if (!CATEGORIES.has(category)) return { handled: "template_event_ignored" };
      await tx.query("UPDATE message_templates SET category = $2, synced_at = $3 WHERE id = $1", [t.id, category, stamp]);
      if (category !== t.category) {
        // Policy reads the stored category: a template moved to MARKETING now needs opt-in and the weekly cap.
        await audit(tx, { brandId, actorKind: "webhook", action: "template.recategorised", targetType: "message_template", targetId: t.id, metadata: { category, previous: t.category } });
        await emitEvent(tx, brandId, "template.status_changed", { template_id: t.id, status: t.status, previous: t.status, reason: `category ${t.category} -> ${category}` });
      }
      return { handled: "template_category_updated" };
    }

    const quality = String(v.new_quality_score ?? "").toUpperCase();
    if (!quality) return { handled: "template_event_ignored" };
    await tx.query("UPDATE message_templates SET quality_rating = $2 WHERE id = $1", [t.id, quality.slice(0, 20)]);
    if (quality !== t.quality_rating) {
      await audit(tx, { brandId, actorKind: "webhook", action: "template.quality_changed", targetType: "message_template", targetId: t.id, metadata: { quality, previous: t.quality_rating } });
    }
    return { handled: "template_quality_updated" };
  });
}

/**
 * A template Meta paused or disabled cannot be sent: pause the campaigns using it before every
 * remaining recipient is burned on a blocked send. Resuming is a human step.
 */
export async function pauseCampaignsForTemplate(tx: Tx, brandId: string, templateId: string, status: string): Promise<number> {
  if (status !== "PAUSED" && status !== "DISABLED") return 0;
  const paused = await many<{ id: string }>(tx, "UPDATE campaigns SET status = 'paused' WHERE template_id = $1 AND status IN ('approved','running') RETURNING id", [templateId]);
  for (const c of paused) {
    await audit(tx, { brandId, actorKind: "system", action: "campaign.paused", targetType: "campaign", targetId: c.id, metadata: { reason: `template_${status.toLowerCase()}`, template_id: templateId } });
  }
  return paused.length;
}

// --- Approval-gated test send -----------------------------------------------------------------

export const TEST_SEND_ACTION = "whatsapp.test_send";

export interface TestSendPayload {
  to: string;
  template_id: string | null;
  text: string | null;
  components: unknown[];
}

export function maskPhone(e164: string): string {
  return e164.length > 7 ? `${e164.slice(0, 3)}${"•".repeat(e164.length - 7)}${e164.slice(-4)}` : "•".repeat(e164.length);
}

/**
 * Preconditions checked when the test send is requested and again when it executes: the number
 * is one of the phone channel's registered test recipients, WhatsApp is at least in sandbox,
 * outbound is not paused, and a template (if any) is APPROVED.
 */
export async function checkTestSend(tx: Tx, p: TestSendPayload): Promise<{ phone: ChannelRow; templateCategory: string | null }> {
  const phone = await getChannel(tx, "whatsapp_phone");
  if (!phone) throw policyDenied("no_phone_number", "No WhatsApp phone number is connected for this brand");
  if (!phone.test_recipients.includes(p.to)) throw policyDenied("not_test_recipient", "Test messages go only to the phone number's registered test recipients");
  const integration = await getIntegration(tx, "whatsapp");
  if (integration.activation_state === "disabled") throw policyDenied("integration_disabled", "WhatsApp is not activated (sandbox or live) for this brand");
  if ((await platformSetting(tx, "outbound_paused", false)) === true) throw policyDenied("platform_paused", "All outbound messaging is paused by a superadmin");
  let templateCategory: string | null = null;
  if (p.template_id) {
    const t = await one<{ status: string; category: string }>(tx, "SELECT status, category FROM message_templates WHERE id = $1", [p.template_id]);
    if (!t) throw policyDenied("template_required", "Template not found for this brand");
    if (t.status !== "APPROVED") throw policyDenied("template_not_approved", `Template status is ${t.status}`);
    templateCategory = t.category;
  }
  return { phone, templateCategory };
}

export function normaliseTestRecipient(raw: string): string {
  const to = toE164(raw);
  if (!to) throw policyDenied("invalid_phone", "Recipient must be a valid phone number in E.164 form");
  return to;
}

/**
 * Executor for whatsapp.test_send, run once after a different person approved it. Records
 * exactly one outbound message through the normal policy path and queues it for the worker,
 * which re-checks policy, honours OUTBOUND_TRANSPORT=dry_run and the rate limiter.
 */
export async function executeTestSend(tx: Tx, deps: Deps, approval: ApprovalRow, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = approval.brand_id;
  if (!brandId) throw new Error("whatsapp.test_send needs a brand");
  const p = payload as unknown as TestSendPayload;
  const { templateCategory } = await checkTestSend(tx, p);
  let contact = await one<{ id: string }>(tx, "SELECT id FROM contacts WHERE phone_e164 = $1 OR wa_id = $2 ORDER BY (phone_e164 = $1) DESC LIMIT 1", [p.to, p.to.slice(1)]);
  if (!contact) {
    contact = await one<{ id: string }>(tx, "INSERT INTO contacts (brand_id, phone_e164, wa_id, name, source) VALUES ($1,$2,$3,'Test recipient','test_recipient') RETURNING id", [
      brandId, p.to, p.to.slice(1),
    ]);
  }
  const sent = await recordOutbound(
    tx,
    deps,
    brandId,
    {
      contactId: contact!.id,
      kind: p.template_id ? "template" : "session",
      purpose: p.template_id ? (templateCategory === "MARKETING" ? "marketing" : "transactional") : "support",
      text: p.text ?? undefined,
      template: p.template_id ? { templateId: p.template_id, components: p.components } : undefined,
      sentBy: { kind: "system", id: `${TEST_SEND_ACTION}:${approval.id}` },
    },
    { test_send_approval_id: approval.id },
  );
  if (!sent.decision.allow) {
    // Thrown: the approval is marked failed with this reason and the blocked row rolls back.
    throw new Error(`Policy refused the test message: ${sent.decision.code} (${sent.decision.message})`);
  }
  // Committed with the approval; a worker that picks the job up first retries until it is visible.
  await deps.queue.enqueue("outbound", "deliver", { brandId, messageId: sent.messageId }, { jobId: `msg-${sent.messageId}` });
  await audit(tx, { brandId, actorKind: "system", action: "whatsapp.test_send_queued", targetType: "message", targetId: sent.messageId, metadata: { approval_id: approval.id, mode: sent.decision.mode } });
  return { message_id: sent.messageId, status: "queued", mode: sent.decision.mode, to: maskPhone(p.to), transport: deps.config.OUTBOUND_TRANSPORT };
}

// --- Status summary ------------------------------------------------------------------------------

/** Read-only WhatsApp summary for one brand. No message bodies, tokens or full phone numbers. */
export async function whatsappStatus(tx: Tx, deps: Deps) {
  const now = deps.now();
  const day = new Date(now.getTime() - 24 * 3600_000);
  const integration = await getIntegration(tx, "whatsapp");
  const phones = await many<{ id: string; external_id: string; display_name: string | null; metadata: Record<string, unknown>; test_recipients: string[] }>(
    tx,
    "SELECT id, external_id, display_name, metadata, test_recipients FROM channel_accounts WHERE kind = 'whatsapp_phone' ORDER BY created_at",
  );
  const wabas = await many<{ id: string; external_id: string; display_name: string | null }>(tx, "SELECT id, external_id, display_name FROM channel_accounts WHERE kind = 'waba' ORDER BY created_at");
  const window = await one<{ open: number; closing_soon: number }>(
    tx,
    `SELECT count(*) FILTER (WHERE last_inbound_at > $1)::int AS open,
            count(*) FILTER (WHERE last_inbound_at > $1 AND last_inbound_at <= $2)::int AS closing_soon
       FROM contacts`,
    [day, new Date(day.getTime() + 2 * 3600_000)],
  );
  const outbound = await many<{ status: string; n: number }>(
    tx,
    "SELECT status, count(*)::int AS n FROM messages WHERE direction = 'outbound' AND created_at > $1 GROUP BY status ORDER BY status",
    [day],
  );
  const inbound = await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM messages WHERE direction = 'inbound' AND created_at > $1", [day]);
  const failures = await many(
    tx,
    `SELECT id, created_at, status_at, kind, purpose, campaign_id,
            coalesce(error->>'code', error->'errors'->0->>'code') AS code,
            coalesce(error->>'title', error->'errors'->0->>'title') AS title,
            error->>'reason' AS reason, coalesce((error->>'needs_template')::boolean, false) AS needs_template
       FROM messages WHERE status = 'failed' ORDER BY created_at DESC LIMIT 10`,
  );
  const templates = await many<{ status: string; n: number }>(tx, "SELECT status, count(*)::int AS n FROM message_templates GROUP BY status ORDER BY status");
  const quality = await many<{ quality_rating: string; n: number }>(
    tx,
    "SELECT quality_rating, count(*)::int AS n FROM message_templates WHERE quality_rating IS NOT NULL GROUP BY quality_rating ORDER BY quality_rating",
  );
  const consent = await one<{ opted_out: number; marketing_granted: number; marketing_revoked: number }>(
    tx,
    `SELECT (SELECT count(*)::int FROM contacts WHERE opted_out_at IS NOT NULL) AS opted_out,
            (SELECT count(*)::int FROM contact_consent_current WHERE channel = 'whatsapp' AND purpose = 'marketing' AND status = 'granted') AS marketing_granted,
            (SELECT count(*)::int FROM contact_consent_current WHERE channel = 'whatsapp' AND purpose = 'marketing' AND status = 'revoked') AS marketing_revoked`,
  );
  const testSends = await many(
    tx,
    `SELECT a.id AS approval_id, a.status, a.created_at, a.result->>'message_id' AS message_id, m.status AS message_status
       FROM approval_requests a LEFT JOIN messages m ON m.id::text = a.result->>'message_id'
      WHERE a.action = $1 ORDER BY a.created_at DESC LIMIT 5`,
    [TEST_SEND_ACTION],
  );
  return {
    integration: { activation_state: integration.activation_state, status: integration.status, last_test_at: integration.last_test_at },
    platform: {
      live_mode: (await platformSetting(tx, "live_mode", false)) === true,
      outbound_paused: (await platformSetting(tx, "outbound_paused", false)) === true,
      transport: deps.config.OUTBOUND_TRANSPORT,
    },
    phone_numbers: phones.map((p) => ({
      id: p.id,
      phone_number_id: p.external_id,
      display_name: p.display_name,
      test_recipients: p.test_recipients.map(maskPhone),
      // Filled by the setup wizard's health check (gateway.getAssetInfo), when it has run.
      health: p.metadata?.health ?? null,
      quality_rating: p.metadata?.quality_rating ?? null,
      messaging_limit: p.metadata?.messaging_limit_tier ?? p.metadata?.messaging_limit ?? null,
    })),
    wabas: wabas.map((w) => ({ id: w.id, waba_id: w.external_id, display_name: w.display_name })),
    service_window: { contacts_open: window?.open ?? 0, closing_within_2h: window?.closing_soon ?? 0 },
    last_24h: { inbound: inbound?.n ?? 0, outbound: Object.fromEntries(outbound.map((r) => [r.status, r.n])) },
    recent_failures: failures,
    templates: { by_status: Object.fromEntries(templates.map((r) => [r.status, r.n])), by_quality: Object.fromEntries(quality.map((r) => [r.quality_rating, r.n])) },
    consent: consent ?? { opted_out: 0, marketing_granted: 0, marketing_revoked: 0 },
    test_sends: testSends,
  };
}
