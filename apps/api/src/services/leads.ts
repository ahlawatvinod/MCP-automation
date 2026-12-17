import { emitEvent } from "../engine/events.ts";
import { toE164 } from "@mikxx/core";
import { audit, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { badRequest, policyDenied } from "../errors.ts";
import { channelCredentials, getChannel, type ChannelRow } from "./credentials.ts";

/**
 * Lead capture and rule-based scoring. Consent is recorded only from explicit evidence:
 * a website/lead form checkbox the brand mapped, or a caller-supplied evidence object.
 * It is never inferred from the fact that someone became a lead.
 */

export type LeadSource = "meta_lead_ad" | "website_form" | "whatsapp" | "instagram_dm" | "manual" | "import";

export interface LeadContactInput {
  phone?: string;
  email?: string;
  name?: string;
}

const ACCEPTED_CONSENT_VALUES = ["yes", "true", "1", "agree", "i agree", "y", "haan", "ok"];

/** Finds a contact by phone (E.164) or email, or creates one. Returns its id. */
export async function upsertContact(tx: Tx, brandId: string, c: LeadContactInput, source: string): Promise<string> {
  const phone = c.phone ? toE164(c.phone) : null;
  if (c.phone && !phone) throw badRequest(`Phone number "${c.phone}" is not a valid number`);
  if (!phone && !c.email) throw badRequest("A lead needs a phone number or an email");
  const existing = phone
    ? await one<{ id: string }>(tx, "SELECT id FROM contacts WHERE phone_e164 = $1", [phone])
    : await one<{ id: string }>(tx, "SELECT id FROM contacts WHERE email = $1", [c.email]);
  if (existing) {
    await tx.query(
      "UPDATE contacts SET name = coalesce(name, $2), email = coalesce(email, $3), phone_e164 = coalesce(phone_e164, $4) WHERE id = $1",
      [existing.id, c.name ?? null, c.email ?? null, phone],
    );
    return existing.id;
  }
  const row = await one<{ id: string }>(
    tx,
    "INSERT INTO contacts (brand_id, phone_e164, email, name, source) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    [brandId, phone, c.email ?? null, c.name ?? null, source],
  );
  return row!.id;
}

export async function recordMarketingConsent(tx: Tx, brandId: string, contactId: string, source: string, evidence: Record<string, unknown>): Promise<void> {
  if (!evidence || Object.keys(evidence).length === 0) throw badRequest("Consent needs evidence (form id, wording shown, timestamp)");
  await tx.query(
    `INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence)
     VALUES ($1,$2,'whatsapp','marketing','granted',$3,$4)`,
    [brandId, contactId, source, evidence],
  );
}

const QUALIFYING_KEYS = ["budget", "timeline", "city", "requirement", "company", "quantity", "service", "interest"];

/** Transparent rule-based score, 0-100. Each rule is listed so a person can audit the number. */
export function scoreLead(input: {
  source: LeadSource;
  hasPhone: boolean;
  hasEmail: boolean;
  hasName: boolean;
  marketingConsent: boolean;
  payload: Record<string, unknown>;
}): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 10;
  reasons.push("base +10");
  if (input.hasPhone) (score += 20), reasons.push("phone +20");
  if (input.hasEmail) (score += 10), reasons.push("email +10");
  if (input.hasName) (score += 5), reasons.push("name +5");
  if (input.source === "whatsapp" || input.source === "instagram_dm") (score += 15), reasons.push("conversational source +15");
  else if (input.source === "meta_lead_ad" || input.source === "website_form") (score += 10), reasons.push("form source +10");
  if (input.marketingConsent) (score += 10), reasons.push("marketing consent +10");
  const keys = Object.keys(input.payload).map((k) => k.toLowerCase());
  let q = 0;
  for (const k of QUALIFYING_KEYS) {
    if (q >= 3) break;
    if (keys.some((x) => x.includes(k))) {
      q++;
      score += 10;
      reasons.push(`${k} given +10`);
    }
  }
  return { score: Math.min(100, score), reasons };
}

export async function rescoreLead(tx: Tx, leadId: string): Promise<{ score: number; reasons: string[]; status: string }> {
  const lead = await one<{ id: string; brand_id: string; source: LeadSource; payload: Record<string, unknown>; contact_id: string | null; status: string; score: number | null }>(
    tx,
    "SELECT id, brand_id, source, payload, contact_id, status, score FROM leads WHERE id = $1",
    [leadId],
  );
  if (!lead) throw policyDenied("not_found", "Lead not found");
  const contact = lead.contact_id
    ? await one<{ phone_e164: string | null; email: string | null; name: string | null; consent: string | null }>(
        tx,
        `SELECT c.phone_e164, c.email, c.name, cc.status AS consent FROM contacts c
           LEFT JOIN contact_consent_current cc ON cc.contact_id = c.id AND cc.channel = 'whatsapp' AND cc.purpose = 'marketing'
          WHERE c.id = $1`,
        [lead.contact_id],
      )
    : null;
  const result = scoreLead({
    source: lead.source,
    hasPhone: Boolean(contact?.phone_e164),
    hasEmail: Boolean(contact?.email),
    hasName: Boolean(contact?.name),
    marketingConsent: contact?.consent === "granted",
    payload: lead.payload ?? {},
  });
  const status = lead.status === "converted" || lead.status === "disqualified" ? lead.status : result.score >= 70 ? "qualified" : "enriched";
  await tx.query("UPDATE leads SET score = $2, status = $3 WHERE id = $1", [leadId, result.score, status]);
  if (lead.contact_id) await tx.query("UPDATE contacts SET lead_score = GREATEST(lead_score, $2) WHERE id = $1", [lead.contact_id, result.score]);
  if (lead.score !== result.score) await emitEvent(tx, lead.brand_id, "lead.scored", { lead_id: leadId, contactId: lead.contact_id, score: result.score, status });
  return { ...result, status };
}

export interface CreateLeadInput {
  source: LeadSource;
  externalId?: string;
  formId?: string;
  contact: LeadContactInput;
  payload: Record<string, unknown>;
  consent?: { marketing: boolean; evidence?: Record<string, unknown> };
}

export async function createLead(tx: Tx, brandId: string, input: CreateLeadInput): Promise<{ lead_id: string; contact_id: string; created: boolean }> {
  if (input.externalId) {
    const dup = await one<{ id: string; contact_id: string }>(tx, "SELECT id, contact_id FROM leads WHERE source = $1 AND external_id = $2", [input.source, input.externalId]);
    if (dup) return { lead_id: dup.id, contact_id: dup.contact_id, created: false };
  }
  const contactId = await upsertContact(tx, brandId, input.contact, input.source);
  if (input.consent?.marketing) await recordMarketingConsent(tx, brandId, contactId, input.source, input.consent.evidence ?? {});
  const lead = await one<{ id: string }>(
    tx,
    `INSERT INTO leads (brand_id, contact_id, source, external_id, form_id, payload) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (brand_id, source, external_id) DO NOTHING RETURNING id`,
    [brandId, contactId, input.source, input.externalId ?? null, input.formId ?? null, input.payload],
  );
  if (!lead) {
    const existing = await one<{ id: string }>(tx, "SELECT id FROM leads WHERE source = $1 AND external_id = $2", [input.source, input.externalId]);
    return { lead_id: existing!.id, contact_id: contactId, created: false };
  }
  await rescoreLead(tx, lead.id);
  await audit(tx, { brandId, actorKind: "system", action: "lead.created", targetType: "lead", targetId: lead.id, metadata: { source: input.source, consent: Boolean(input.consent?.marketing) } });
  await emitEvent(tx, brandId, "lead.created", { lead_id: lead.id, contactId, source: input.source, consent_marketing: Boolean(input.consent?.marketing) });
  return { lead_id: lead.id, contact_id: contactId, created: true };
}

/** Where the brand told us which form field is the marketing opt-in checkbox. */
function consentMapping(page: ChannelRow, form: ChannelRow | null, formId: string): { field: string; values: string[] } | null {
  const sources = [form?.metadata, (page.metadata.forms as Record<string, Record<string, unknown>> | undefined)?.[formId], page.metadata];
  for (const m of sources) {
    const field = m?.lead_consent_field ?? m?.consent_field;
    if (typeof field === "string" && field) {
      const values = Array.isArray(m?.lead_consent_values) ? (m!.lead_consent_values as unknown[]).map((v) => String(v).toLowerCase()) : ACCEPTED_CONSENT_VALUES;
      return { field, values };
    }
  }
  return null;
}

/**
 * Called by the webhook handler for leadgen changes. Fetches the lead from Meta with the page's
 * token, then stores it. Idempotent on (source, leadgen id).
 */
export async function ingestMetaLead(
  deps: Deps,
  brandId: string,
  ref: { leadgenId: string; formId: string; pageId: string },
): Promise<{ lead_id: string; contact_id: string; created: boolean; consent_recorded: boolean }> {
  const ctx = await deps.db.brand(brandId, async (tx) => {
    const existing = await one<{ id: string; contact_id: string }>(tx, "SELECT id, contact_id FROM leads WHERE source = 'meta_lead_ad' AND external_id = $1", [ref.leadgenId]);
    if (existing) return { existing };
    const page = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = 'facebook_page' AND external_id = $1", [ref.pageId]);
    if (!page) throw policyDenied("channel_missing", `Page ${ref.pageId} is not registered for this brand`);
    const form = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = 'lead_form' AND external_id = $1", [ref.formId]);
    const creds = await channelCredentials(tx, deps, brandId, page, "meta_app");
    return { page, form, creds };
  });
  if ("existing" in ctx && ctx.existing) return { lead_id: ctx.existing.id, contact_id: ctx.existing.contact_id, created: false, consent_recorded: false };
  const { page, form, creds } = ctx as { page: ChannelRow; form: ChannelRow | null; creds: { accessToken: string } };

  const lead = await deps.meta.getLead(creds, ref.leadgenId);
  const fields: Record<string, string> = {};
  for (const f of lead.field_data ?? []) fields[f.name] = (f.values ?? []).join(", ");
  const name = fields.full_name ?? ([fields.first_name, fields.last_name].filter(Boolean).join(" ") || undefined);
  const phone = fields.phone_number ?? fields.phone;
  const email = fields.email;

  const mapping = consentMapping(page, form, ref.formId);
  const consentValue = mapping ? fields[mapping.field] : undefined;
  const consentGiven = Boolean(mapping && consentValue !== undefined && mapping.values.includes(consentValue.trim().toLowerCase()));

  return deps.db.brand(brandId, async (tx) => {
    const out = await createLead(tx, brandId, {
      source: "meta_lead_ad",
      externalId: ref.leadgenId,
      formId: ref.formId,
      contact: { phone, email, name },
      payload: { ...fields, meta_created_time: lead.created_time, page_id: ref.pageId },
      consent: consentGiven
        ? {
            marketing: true,
            evidence: { form_id: ref.formId, leadgen_id: ref.leadgenId, page_id: ref.pageId, field: mapping!.field, value: consentValue, created_time: lead.created_time },
          }
        : undefined,
    });
    return { ...out, consent_recorded: consentGiven && out.created };
  });
}

// Re-export for routes that need the channel helper without importing credentials directly.
export { getChannel };
