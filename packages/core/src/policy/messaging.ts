/**
 * WhatsApp outbound policy. Pure function: callers load the facts, this decides.
 * Rules follow WhatsApp Business Platform policy:
 *  - Free-form (session) messages only inside 24 hours of the customer's last inbound message.
 *  - Outside the window, only pre-approved templates may be sent.
 *  - Marketing needs an explicit marketing opt-in; any opt-out blocks marketing everywhere.
 *  - Opted-out contacts receive nothing except utility/authentication templates they triggered.
 *  - While the platform is not in live mode, traffic goes only to registered test recipients.
 */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type Purpose = "marketing" | "transactional" | "support";
export type ConsentStatus = "granted" | "revoked" | "none";
export type TemplateStatus = "DRAFT" | "PENDING" | "APPROVED" | "REJECTED" | "PAUSED" | "DISABLED";
export type TemplateCategory = "MARKETING" | "UTILITY" | "AUTHENTICATION";

export interface OutboundFacts {
  now: Date;
  kind: "session" | "template";
  purpose: Purpose;
  contact: {
    phoneE164: string | null;
    optedOutAt: Date | null;
    lastInboundAt: Date | null;
    marketingConsent: ConsentStatus;
    /** Number of marketing messages sent to this contact in the last 7 days. */
    marketingSentLast7d: number;
  };
  template?: { status: TemplateStatus; category: TemplateCategory };
  brand: { status: "active" | "suspended" | "archived"; integrationState: "disabled" | "sandbox" | "live" };
  platform: { liveMode: boolean; outboundPaused: boolean };
  limits: { marketingPerContactPerWeek: number };
  /** E.164 numbers allowed in sandbox mode. */
  testRecipients: readonly string[];
  /** True when the message belongs to an approved bulk campaign. */
  campaignApproved?: boolean;
  /** True when this send is a single message (not bulk). Bulk marketing always needs approval. */
  isBulk?: boolean;
}

export type DenyCode =
  | "platform_paused"
  | "brand_inactive"
  | "integration_disabled"
  | "sandbox_recipient_not_allowed"
  | "missing_phone"
  | "opted_out"
  | "no_marketing_consent"
  | "outside_service_window"
  | "template_required"
  | "template_not_approved"
  | "template_category_mismatch"
  | "frequency_cap"
  | "bulk_requires_approval";

export type OutboundDecision =
  | { allow: true; mode: "live" | "sandbox"; reasons: string[] }
  | { allow: false; code: DenyCode; message: string };

export function windowOpen(lastInboundAt: Date | null, now: Date): boolean {
  return lastInboundAt !== null && now.getTime() - lastInboundAt.getTime() < SERVICE_WINDOW_MS;
}

export function windowExpiresAt(lastInboundAt: Date | null): Date | null {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + SERVICE_WINDOW_MS) : null;
}

const deny = (code: DenyCode, message: string): OutboundDecision => ({ allow: false, code, message });

export function decideOutbound(f: OutboundFacts): OutboundDecision {
  if (f.platform.outboundPaused) return deny("platform_paused", "All outbound messaging is paused by a superadmin.");
  if (f.brand.status !== "active") return deny("brand_inactive", "Brand is not active.");
  if (f.brand.integrationState === "disabled") return deny("integration_disabled", "WhatsApp is not activated for this brand.");
  if (!f.contact.phoneE164) return deny("missing_phone", "Contact has no WhatsApp number.");

  const live = f.platform.liveMode && f.brand.integrationState === "live";
  if (!live && !f.testRecipients.includes(f.contact.phoneE164)) {
    return deny("sandbox_recipient_not_allowed", "Sandbox mode: recipient is not a registered test number.");
  }

  const isMarketing = f.purpose === "marketing" || f.template?.category === "MARKETING";

  if (f.contact.optedOutAt) {
    // After STOP, only utility/authentication templates the customer depends on may go out.
    const allowedAfterOptOut = f.kind === "template" && f.template && f.template.category !== "MARKETING" && !isMarketing;
    if (!allowedAfterOptOut) return deny("opted_out", "Contact opted out.");
  }

  if (isMarketing) {
    if (f.contact.marketingConsent !== "granted") return deny("no_marketing_consent", "No marketing opt-in on record.");
    if (f.isBulk && !f.campaignApproved) return deny("bulk_requires_approval", "Bulk marketing needs an approved campaign.");
    if (f.contact.marketingSentLast7d >= f.limits.marketingPerContactPerWeek) {
      return deny("frequency_cap", `Marketing frequency cap reached (${f.limits.marketingPerContactPerWeek}/week).`);
    }
  }

  if (f.kind === "session") {
    if (!windowOpen(f.contact.lastInboundAt, f.now)) {
      return deny("outside_service_window", "24-hour customer service window is closed; use an approved template.");
    }
    if (isMarketing) return deny("template_required", "Marketing content must use an approved MARKETING template.");
  } else {
    if (!f.template) return deny("template_required", "Template details missing.");
    if (f.template.status !== "APPROVED") return deny("template_not_approved", `Template status is ${f.template.status}.`);
    if (f.purpose === "marketing" && f.template.category !== "MARKETING") {
      return deny("template_category_mismatch", "Marketing purpose requires a MARKETING template.");
    }
    if (f.purpose !== "marketing" && f.template.category === "MARKETING") {
      return deny("template_category_mismatch", "MARKETING template used for a non-marketing purpose.");
    }
  }

  return { allow: true, mode: live ? "live" : "sandbox", reasons: [live ? "live" : "sandbox test recipient"] };
}

/** Opt-out / opt-in keywords (English, Hindi and Hinglish). Whole-message match, case-insensitive. */
const OPT_OUT = ["stop", "stop all", "unsubscribe", "cancel", "end", "quit", "optout", "opt out", "opt-out", "band karo", "बंद करो", "बंद", "रोकें", "mat bhejo"];
const OPT_IN = ["start", "subscribe", "unstop", "yes subscribe", "shuru karo", "शुरू करो"];

export type KeywordIntent = "opt_out" | "opt_in" | null;

export function detectConsentKeyword(text: string | null | undefined): KeywordIntent {
  if (!text) return null;
  const t = text.trim().toLowerCase().replace(/[.!\s]+$/u, "").replace(/\s+/gu, " ");
  if (OPT_OUT.includes(t)) return "opt_out";
  if (OPT_IN.includes(t)) return "opt_in";
  return null;
}

/** Normalise an Indian-default phone number to E.164. Returns null when it cannot be trusted. */
export function toE164(raw: string, defaultCountry = "91"): string | null {
  const digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return /^\+[1-9]\d{6,14}$/.test(digits) ? digits : null;
  const d = digits.replace(/^00/, "");
  if (raw.trim().startsWith("00")) return /^[1-9]\d{6,14}$/.test(d) ? `+${d}` : null;
  if (d.length === 10 && defaultCountry === "91" && /^[6-9]/.test(d)) return `+91${d}`;
  if (d.length === 11 && d.startsWith("0") && defaultCountry === "91") return `+91${d.slice(1)}`;
  if (d.length > 10 && /^[1-9]\d{6,14}$/.test(d)) return `+${d}`;
  return null;
}
