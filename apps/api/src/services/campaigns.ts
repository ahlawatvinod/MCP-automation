import { emitEvent } from "../engine/events.ts";
import { campaignAction } from "@mikxx/core";
import { audit, many, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { conflict, notFound, policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";

/**
 * WhatsApp marketing campaigns.
 *
 * draft -> request-launch (audience preview, template check) -> approval (campaign.launch or
 * campaign.launch_large) -> approved -> worker job materialises recipients (audience re-resolved
 * at send time) and sends in batches through sendMessage, which re-checks the full outbound
 * policy for every recipient. Pause stops the next batch; resuming re-enqueues.
 */

export const CAMPAIGN_BATCH_SIZE = 100;

export interface AudienceFilter {
  tags?: string[];
  crm_stage?: string | string[];
  min_lead_score?: number;
}

export type ExclusionReason = "missing_phone" | "opted_out" | "no_marketing_consent" | "frequency_cap";

export interface AudienceMember {
  contact_id: string;
  eligible: boolean;
  reason: ExclusionReason | null;
}

export interface CampaignRow {
  id: string;
  brand_id: string;
  name: string;
  channel: string;
  template_id: string | null;
  template_params: Record<string, unknown>;
  audience_filter: AudienceFilter;
  audience_count: number | null;
  scheduled_at: Date | null;
  status: string;
  approval_id: string | null;
  stats: Record<string, unknown>;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Weekly marketing cap per contact, shared by campaigns and messaging.loadOutboundFacts.
 * A brand may lower the platform cap, never raise it. Brand values are read from
 * settings.marketing_per_contact_per_week (written by the consent policy setup item),
 * settings.consent.current.marketing_per_contact_per_week and
 * settings.consent.marketing_frequency_cap_per_week; the lowest valid value wins.
 */
export async function marketingCap(tx: Tx, brandId: string): Promise<number> {
  const limits = await platformSetting<Record<string, unknown>>(tx, "default_rate_limits", {});
  const n = Number(limits.marketing_per_contact_per_week);
  const platformCap = Number.isInteger(n) && n > 0 ? n : 2;
  const brand = await one<{ settings: Record<string, unknown> }>(tx, "SELECT settings FROM brands WHERE id = $1", [brandId]);
  const consent = (brand?.settings?.consent ?? {}) as { marketing_frequency_cap_per_week?: unknown; current?: { marketing_per_contact_per_week?: unknown } };
  const own = [brand?.settings?.marketing_per_contact_per_week, consent.marketing_frequency_cap_per_week, consent.current?.marketing_per_contact_per_week]
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= 0);
  return Math.min(platformCap, ...own.map((v) => Math.floor(v)));
}

/** Resolves who the campaign may reach right now, with the reason each excluded contact is out. */
export async function resolveAudience(tx: Tx, brandId: string, filter: AudienceFilter, now: Date): Promise<AudienceMember[]> {
  const stages = filter.crm_stage === undefined ? null : Array.isArray(filter.crm_stage) ? filter.crm_stage : [filter.crm_stage];
  const cap = await marketingCap(tx, brandId);
  const rows = await many<{ id: string; phone_e164: string | null; opted_out_at: Date | null; consent: string; sent7: number }>(
    tx,
    `SELECT c.id, c.phone_e164, c.opted_out_at, coalesce(cc.status, 'none') AS consent,
            (SELECT count(*)::int FROM messages m
              WHERE m.contact_id = c.id AND m.direction = 'outbound' AND m.purpose = 'marketing'
                AND m.status IN ('queued','sent','delivered','read','dry_run')
                AND m.created_at > $4::timestamptz - interval '7 days') AS sent7
       FROM contacts c
       LEFT JOIN contact_consent_current cc ON cc.contact_id = c.id AND cc.channel = 'whatsapp' AND cc.purpose = 'marketing'
      WHERE ($1::text[] IS NULL OR c.tags && $1::text[])
        AND ($2::text[] IS NULL OR c.crm_stage = ANY($2::text[]))
        AND ($3::int IS NULL OR c.lead_score >= $3::int)
      ORDER BY c.created_at, c.id`,
    [filter.tags?.length ? filter.tags : null, stages, filter.min_lead_score ?? null, now],
  );
  return rows.map((r) => {
    let reason: ExclusionReason | null = null;
    if (!r.phone_e164) reason = "missing_phone";
    else if (r.opted_out_at) reason = "opted_out";
    else if (r.consent !== "granted") reason = "no_marketing_consent";
    else if (r.sent7 >= cap) reason = "frequency_cap";
    return { contact_id: r.id, eligible: reason === null, reason };
  });
}

export function summariseAudience(members: AudienceMember[]) {
  const excluded: Record<string, number> = {};
  for (const m of members) if (m.reason) excluded[m.reason] = (excluded[m.reason] ?? 0) + 1;
  return { total: members.length, eligible: members.filter((m) => m.eligible).length, excluded };
}

export async function getCampaign(tx: Tx, id: string): Promise<CampaignRow> {
  const c = await one<CampaignRow>(tx, "SELECT * FROM campaigns WHERE id = $1", [id]);
  if (!c) throw notFound("Campaign");
  return c;
}

/** Template must exist, be APPROVED by Meta and be a MARKETING template. */
export async function assertMarketingTemplate(tx: Tx, templateId: string | null): Promise<void> {
  if (!templateId) throw policyDenied("template_required", "Campaign has no template");
  const t = await one<{ status: string; category: string }>(tx, "SELECT status, category FROM message_templates WHERE id = $1", [templateId]);
  if (!t) throw policyDenied("template_required", "Template not found for this brand");
  if (t.status !== "APPROVED") throw policyDenied("template_not_approved", `Template status is ${t.status}`);
  if (t.category !== "MARKETING") throw policyDenied("template_category_mismatch", "Campaigns need a MARKETING template");
}

/**
 * Brings a row waiting on an approval in line with that approval's outcome.
 * Works for any table with (status, approval_id) where the waiting state is 'pending_approval'.
 */
export async function syncWithApproval(
  tx: Tx,
  table: "campaigns" | "social_posts" | "ad_campaigns",
  row: { id: string; status: string; approval_id: string | null },
  now: Date,
): Promise<string> {
  if (row.status !== "pending_approval" || !row.approval_id) return row.status;
  const a = await one<{ status: string; expires_at: Date }>(tx, "SELECT status, expires_at FROM approval_requests WHERE id = $1", [row.approval_id]);
  if (!a) return row.status;
  let next: string | null = null;
  if (a.status === "rejected") next = "rejected";
  // A failed executor means the external step did not happen; posts and ads say so honestly.
  else if (a.status === "failed") next = table === "campaigns" ? "rejected" : "failed";
  else if (a.status === "expired" || (a.status === "pending" && a.expires_at.getTime() <= now.getTime())) next = "draft";
  else if (a.status === "cancelled") next = "draft";
  if (!next) return row.status;
  if (a.status === "pending") await tx.query("UPDATE approval_requests SET status = 'expired' WHERE id = $1 AND status = 'pending'", [row.approval_id]);
  await tx.query(`UPDATE ${table} SET status = $2 WHERE id = $1 AND status = 'pending_approval'`, [row.id, next]);
  return next;
}

export async function requestLaunch(
  tx: Tx,
  deps: Deps,
  brandId: string,
  campaignId: string,
  requestedBy: NewApproval["requestedBy"],
): Promise<{ approval_id: string; audience: ReturnType<typeof summariseAudience> }> {
  const c = await one<CampaignRow>(tx, "SELECT * FROM campaigns WHERE id = $1 FOR UPDATE", [campaignId]);
  if (!c) throw notFound("Campaign");
  const status = await syncWithApproval(tx, "campaigns", c, deps.now());
  if (status !== "draft" && status !== "rejected") throw conflict(`Campaign is ${status}; only drafts can be submitted`);
  await assertMarketingTemplate(tx, c.template_id);
  const audience = summariseAudience(await resolveAudience(tx, brandId, c.audience_filter, deps.now()));
  if (audience.eligible === 0) throw policyDenied("empty_audience", "No contacts are eligible (consent, opt-out and frequency rules applied)", audience);
  const action = campaignAction(audience.eligible);
  const approval = await requestApproval(tx, deps, {
    brandId,
    action,
    title: `Launch campaign "${c.name}" to ${audience.eligible} contacts`,
    payload: {
      brand_id: brandId,
      campaign_id: c.id,
      template_id: c.template_id,
      template_params: c.template_params,
      audience_filter: c.audience_filter,
      eligible_at_request: audience.eligible,
      excluded_at_request: audience.excluded,
      scheduled_at: c.scheduled_at ? new Date(c.scheduled_at).toISOString() : null,
    },
    requestedBy,
    targetType: "campaign",
    targetId: c.id,
  });
  await tx.query("UPDATE campaigns SET status = 'pending_approval', approval_id = $2, audience_count = $3 WHERE id = $1", [c.id, approval.id, audience.eligible]);
  return { approval_id: approval.id, audience };
}

/** Approval executor for campaign.launch and campaign.launch_large. */
export async function onLaunchApproved(tx: Tx, deps: Deps, approvalBrandId: string | null, payload: Record<string, unknown>) {
  if (payload.brand_id !== approvalBrandId) throw new Error("Payload brand does not match the approval's brand");
  const c = await one<CampaignRow>(tx, "SELECT * FROM campaigns WHERE id = $1 FOR UPDATE", [String(payload.campaign_id)]);
  if (!c) throw new Error("Campaign no longer exists");
  if (c.status !== "pending_approval") throw new Error(`Campaign is ${c.status}, not pending approval`);
  if (c.template_id !== payload.template_id || JSON.stringify(c.audience_filter) !== JSON.stringify(payload.audience_filter)) {
    throw new Error("Campaign changed after approval was requested");
  }
  await tx.query("UPDATE campaigns SET status = 'approved' WHERE id = $1", [c.id]);
  const delayMs = c.scheduled_at ? Math.max(0, new Date(c.scheduled_at).getTime() - deps.now().getTime()) : 0;
  await deps.queue.enqueue("campaigns", "campaign.dispatch", { brandId: c.brand_id, campaignId: c.id }, { delayMs, jobId: `campaign-${c.id}-start` });
  await audit(tx, { brandId: c.brand_id, actorKind: "system", action: "campaign.approved", targetType: "campaign", targetId: c.id, metadata: { delay_ms: delayMs } });
  return { campaign_id: c.id, status: "approved", scheduled_delay_ms: delayMs };
}

// --- Sending -------------------------------------------------------------------------------

export interface CampaignSendRequest {
  contactId: string;
  kind: "template";
  purpose: "marketing";
  template: { templateId: string; components?: unknown[] };
  sentBy: { kind: "campaign"; id: string };
  campaignId: string;
  isBulk: true;
  campaignApproved: true;
}
export type CampaignSender = (
  deps: Deps,
  brandId: string,
  req: CampaignSendRequest,
) => Promise<{ messageId: string; status: string; decision: unknown }>;

let senderOverride: CampaignSender | null = null;

/** Tests inject a sender; production uses sendMessage from services/messaging.ts. */
export function setCampaignSender(fn: CampaignSender | null): void {
  senderOverride = fn;
}

async function campaignSender(): Promise<CampaignSender> {
  if (senderOverride) return senderOverride;
  const mod = (await import(new URL("./messaging.ts", import.meta.url).href)) as { sendMessage: CampaignSender };
  return mod.sendMessage;
}

function templateComponents(params: Record<string, unknown>): unknown[] | undefined {
  const c = (params as { components?: unknown }).components;
  return Array.isArray(c) ? c : undefined;
}

/**
 * Worker entry point (queue 'campaigns'). Idempotent and resumable: recipients are claimed
 * atomically (pending -> queued) so a retried job never sends twice.
 */
export async function processCampaignJob(deps: Deps, data: Record<string, unknown>): Promise<void> {
  const brandId = String(data.brandId);
  const campaignId = String(data.campaignId);

  // 1. Start or resume.
  const state = await deps.db.brand(brandId, async (tx) => {
    const c = await one<CampaignRow>(tx, "SELECT * FROM campaigns WHERE id = $1 FOR UPDATE", [campaignId]);
    if (!c) return { go: false as const, reason: "missing" };
    if (c.status === "pending_approval") throw new Error("Campaign approval not yet committed; retry");
    if (c.status !== "approved" && c.status !== "running") return { go: false as const, reason: c.status };
    if (c.status === "approved") {
      // Re-resolve the audience at send time: consent or opt-outs may have changed since approval.
      const members = await resolveAudience(tx, brandId, c.audience_filter, deps.now());
      for (const m of members) {
        await tx.query(
          `INSERT INTO campaign_recipients (campaign_id, brand_id, contact_id, status, skip_reason)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (campaign_id, contact_id) DO NOTHING`,
          [c.id, brandId, m.contact_id, m.eligible ? "pending" : "skipped", m.reason],
        );
      }
      await tx.query("UPDATE campaigns SET status = 'running' WHERE id = $1", [c.id]);
      await audit(tx, { brandId, actorKind: "system", action: "campaign.started", targetType: "campaign", targetId: c.id, metadata: summariseAudience(members) });
    }
    // Only 'pending' recipients are ever claimed. A recipient left 'queued' by a crashed run
    // stays queued (visible in stats) and is never resent, so retries cannot duplicate messages.
    const batch = await many<{ contact_id: string }>(
      tx,
      `UPDATE campaign_recipients SET status = 'queued'
        WHERE campaign_id = $1 AND contact_id IN (
          SELECT contact_id FROM campaign_recipients WHERE campaign_id = $1 AND status = 'pending'
          ORDER BY contact_id LIMIT $2 FOR UPDATE SKIP LOCKED)
        RETURNING contact_id`,
      [c.id, CAMPAIGN_BATCH_SIZE],
    );
    return { go: true as const, campaign: c, batch };
  });
  if (!state.go) return;

  // 2. Send the claimed batch. sendMessage re-applies consent, opt-out, template, cap and sandbox rules.
  const send = await campaignSender();
  const { campaign, batch } = state;
  for (const r of batch) {
    let status: string;
    let skip: string | null = null;
    let messageId: string | null = null;
    try {
      const out = await send(deps, brandId, {
        contactId: r.contact_id,
        kind: "template",
        purpose: "marketing",
        template: { templateId: campaign.template_id!, components: templateComponents(campaign.template_params) },
        sentBy: { kind: "campaign", id: campaign.id },
        campaignId: campaign.id,
        isBulk: true,
        campaignApproved: true,
      });
      messageId = out.messageId ?? null;
      if (out.status === "blocked") {
        status = "skipped";
        skip = String((out.decision as { code?: string } | undefined)?.code ?? "policy_blocked");
      } else status = out.status === "sent" ? "sent" : "queued";
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code && code.startsWith("policy.")) {
        status = "skipped";
        skip = code.slice("policy.".length);
      } else {
        status = "failed";
        skip = (e as Error).message.slice(0, 200);
      }
    }
    await deps.db.brand(brandId, (tx) =>
      tx.query("UPDATE campaign_recipients SET status = $3, skip_reason = $4, message_id = $5 WHERE campaign_id = $1 AND contact_id = $2", [
        campaign.id, r.contact_id, status, skip, messageId,
      ]),
    );
  }

  // 3. Continue, pause or finish.
  await deps.db.brand(brandId, async (tx) => {
    const c = await one<{ status: string }>(tx, "SELECT status FROM campaigns WHERE id = $1 FOR UPDATE", [campaign.id]);
    const counts = await many<{ status: string; n: number }>(
      tx,
      "SELECT status, count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1 GROUP BY status",
      [campaign.id],
    );
    const stats = Object.fromEntries(counts.map((x) => [x.status, x.n]));
    const pending = stats.pending ?? 0;
    if (c?.status === "running" && pending === 0) {
      await tx.query("UPDATE campaigns SET status = 'completed', stats = $2 WHERE id = $1", [campaign.id, stats]);
      await audit(tx, { brandId, actorKind: "system", action: "campaign.completed", targetType: "campaign", targetId: campaign.id, metadata: stats });
      await emitEvent(tx, brandId, "campaign.completed", { campaign_id: campaign.id, stats });
    } else {
      await tx.query("UPDATE campaigns SET stats = $2 WHERE id = $1", [campaign.id, stats]);
      if (c?.status === "running" && pending > 0) {
        await deps.queue.enqueue("campaigns", "campaign.dispatch", { brandId, campaignId: campaign.id });
      }
    }
  });
}

export async function pauseCampaign(tx: Tx, campaignId: string): Promise<string> {
  const c = await one<{ status: string }>(tx, "SELECT status FROM campaigns WHERE id = $1 FOR UPDATE", [campaignId]);
  if (!c) throw notFound("Campaign");
  if (!["approved", "running"].includes(c.status)) throw conflict(`Campaign is ${c.status}; only approved or running campaigns can be paused`);
  await tx.query("UPDATE campaigns SET status = 'paused' WHERE id = $1", [campaignId]);
  return "paused";
}

/** Resume a paused campaign: back to running and a fresh dispatch job. Policy is re-checked per send. */
export async function resumeCampaign(tx: Tx, deps: Deps, brandId: string, campaignId: string): Promise<string> {
  const c = await one<{ status: string }>(tx, "SELECT status FROM campaigns WHERE id = $1 FOR UPDATE", [campaignId]);
  if (!c) throw notFound("Campaign");
  if (c.status !== "paused") throw conflict(`Campaign is ${c.status}; only paused campaigns can resume`);
  const started = await one(tx, "SELECT 1 FROM campaign_recipients WHERE campaign_id = $1 LIMIT 1", [campaignId]);
  await tx.query("UPDATE campaigns SET status = $2 WHERE id = $1", [campaignId, started ? "running" : "approved"]);
  await deps.queue.enqueue("campaigns", "campaign.dispatch", { brandId, campaignId });
  return started ? "running" : "approved";
}
