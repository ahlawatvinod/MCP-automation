/**
 * WhatsApp outbound policy. Pure function: callers load the facts, this decides.
 * Rules follow WhatsApp Business Platform policy:
 *  - Free-form (session) messages only inside 24 hours of the customer's last inbound message.
 *  - Outside the window, only pre-approved templates may be sent.
 *  - Marketing needs an explicit marketing opt-in; any opt-out blocks marketing everywhere.
 *  - Opted-out contacts receive no business-initiated message of any kind (templates included).
 *    Only when the customer writes again after opting out may a non-marketing free-form service
 *    reply go out, inside the 24-hour window that new message opened. START opts back in.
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
    // Meta: respect every opt-out request. Nothing business-initiated after STOP; a customer who
    // writes again afterwards may get a service reply to that message (session, non-marketing).
    const wroteSince = f.contact.lastInboundAt !== null && f.contact.lastInboundAt.getTime() > f.contact.optedOutAt.getTime();
    const serviceReply = f.kind === "session" && !isMarketing && wroteSince;
    if (!serviceReply) return deny("opted_out", "Contact opted out.");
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

function normaliseKeyword(text: string): string {
  return text.trim().toLowerCase().replace(/[.!\s]+$/u, "").replace(/\s+/gu, " ");
}

/** Brand-configured extra keywords (brands.settings.consent.extra_opt_out_keywords / extra_opt_in_keywords). */
export interface ExtraKeywords {
  optOut?: readonly unknown[];
  optIn?: readonly unknown[];
}

export function detectConsentKeyword(text: string | null | undefined, extra: ExtraKeywords = {}): KeywordIntent {
  if (!text) return null;
  const t = normaliseKeyword(text);
  const own = (list: readonly unknown[] | undefined) => (list ?? []).filter((k): k is string => typeof k === "string" && k.trim() !== "").map(normaliseKeyword);
  // Opt-out wins when a brand lists the same word in both lists.
  if (OPT_OUT.includes(t) || own(extra.optOut).includes(t)) return "opt_out";
  if (OPT_IN.includes(t) || own(extra.optIn).includes(t)) return "opt_in";
  return null;
}

/**
 * What to do with a WhatsApp Cloud API error code on send (synchronous) or in a failed status
 * (asynchronous). Rate limits back off exponentially with a cap and a bounded number of attempts;
 * everything else fails the message without retrying.
 */
export type MetaErrorHandling =
  | { action: "retry"; reason: "throughput" | "pair_rate_limit" | "spam_rate_limit" | "rate_limit"; delayMs: number; maxAttempts: number; scope: "phone" | "recipient" }
  | { action: "fail"; reason: string; needsTemplate?: boolean; marketingOptOut?: boolean };

const RETRY: Record<number, { reason: "throughput" | "pair_rate_limit" | "spam_rate_limit"; base: number; cap: number; max: number; scope: "phone" | "recipient" }> = {
  130429: { reason: "throughput", base: 2_000, cap: 60_000, max: 6, scope: "phone" }, // per-number throughput reached
  131056: { reason: "pair_rate_limit", base: 10_000, cap: 600_000, max: 5, scope: "recipient" }, // too many to the same user
  131048: { reason: "spam_rate_limit", base: 900_000, cap: 4 * 3600_000, max: 3, scope: "phone" }, // number restricted for quality
};
const GENERIC_RATE_LIMIT = new Set([4, 17, 32, 613, 80007]);

export function metaErrorHandling(code: number | null | undefined, attempt = 0): MetaErrorHandling {
  const r = code != null ? RETRY[code] : undefined;
  if (r) return { action: "retry", reason: r.reason, delayMs: Math.min(r.cap, r.base * 2 ** attempt), maxAttempts: r.max, scope: r.scope };
  if (code != null && GENERIC_RATE_LIMIT.has(code)) return { action: "retry", reason: "rate_limit", delayMs: Math.min(300_000, 5_000 * 2 ** attempt), maxAttempts: 5, scope: "phone" };
  if (code === 131047) return { action: "fail", reason: "reengagement_required", needsTemplate: true };
  if (code === 131026) return { action: "fail", reason: "undeliverable" };
  if (code === 131050) return { action: "fail", reason: "user_stopped_marketing", marketingOptOut: true };
  if (code === 131049) return { action: "fail", reason: "not_delivered_ecosystem_limit" };
  if (code === 131051) return { action: "fail", reason: "unsupported_message_type" };
  if (code === 132000 || code === 132001 || code === 132012) return { action: "fail", reason: "template_error" };
  return { action: "fail", reason: code != null ? `meta_error_${code}` : "unknown_error" };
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
