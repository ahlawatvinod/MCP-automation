import { describe, expect, it } from "vitest";
import { decideOutbound, detectConsentKeyword, toE164, type OutboundFacts } from "@mikxx/core";

const now = new Date("2026-12-17T10:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);

function facts(over: Partial<Omit<OutboundFacts, "contact">> & { contact?: Partial<OutboundFacts["contact"]> } = {}): OutboundFacts {
  const base: OutboundFacts = {
    now,
    kind: "session",
    purpose: "support",
    contact: { phoneE164: "+919800000001", optedOutAt: null, lastInboundAt: hoursAgo(1), marketingConsent: "none", marketingSentLast7d: 0 },
    brand: { status: "active", integrationState: "live" },
    platform: { liveMode: true, outboundPaused: false },
    limits: { marketingPerContactPerWeek: 2 },
    testRecipients: [],
  };
  return { ...base, ...over, contact: { ...base.contact, ...(over.contact ?? {}) } };
}

const denied = (f: OutboundFacts) => {
  const d = decideOutbound(f);
  return d.allow ? null : d.code;
};

describe("WhatsApp outbound policy", () => {
  it("allows a support reply inside the 24h window", () => {
    expect(decideOutbound(facts())).toMatchObject({ allow: true, mode: "live" });
  });

  it("blocks free-form messages once the 24h window has closed", () => {
    expect(denied(facts({ contact: { lastInboundAt: hoursAgo(25) } }))).toBe("outside_service_window");
    expect(denied(facts({ contact: { lastInboundAt: null } }))).toBe("outside_service_window");
  });

  it("allows an approved utility template outside the window", () => {
    expect(
      decideOutbound(facts({ kind: "template", purpose: "transactional", contact: { lastInboundAt: null }, template: { status: "APPROVED", category: "UTILITY" } })).allow,
    ).toBe(true);
  });

  it("refuses unapproved templates", () => {
    for (const status of ["DRAFT", "PENDING", "REJECTED", "PAUSED", "DISABLED"] as const) {
      expect(denied(facts({ kind: "template", purpose: "transactional", template: { status, category: "UTILITY" } }))).toBe("template_not_approved");
    }
  });

  it("requires marketing consent for marketing", () => {
    const f = facts({ kind: "template", purpose: "marketing", template: { status: "APPROVED", category: "MARKETING" } });
    expect(denied(f)).toBe("no_marketing_consent");
    expect(denied({ ...f, contact: { ...f.contact, marketingConsent: "revoked" } })).toBe("no_marketing_consent");
    expect(decideOutbound({ ...f, contact: { ...f.contact, marketingConsent: "granted" } }).allow).toBe(true);
  });

  it("treats a MARKETING template as marketing even if the caller says otherwise", () => {
    expect(denied(facts({ kind: "template", purpose: "transactional", template: { status: "APPROVED", category: "MARKETING" } }))).toBe("no_marketing_consent");
  });

  it("never sends marketing as a free-form session message", () => {
    expect(denied(facts({ purpose: "marketing", contact: { marketingConsent: "granted" } }))).toBe("template_required");
  });

  it("blocks every business-initiated message after opt-out, templates included", () => {
    // Opted out after the customer's last message: nothing goes out.
    const optedOut = { optedOutAt: hoursAgo(0.5), lastInboundAt: hoursAgo(1) };
    expect(denied(facts({ contact: optedOut }))).toBe("opted_out");
    expect(denied(facts({ kind: "template", purpose: "marketing", contact: { ...optedOut, marketingConsent: "granted" }, template: { status: "APPROVED", category: "MARKETING" } }))).toBe("opted_out");
    expect(denied(facts({ kind: "template", purpose: "transactional", contact: optedOut, template: { status: "APPROVED", category: "AUTHENTICATION" } }))).toBe("opted_out");
    expect(denied(facts({ kind: "template", purpose: "transactional", contact: optedOut, template: { status: "APPROVED", category: "UTILITY" } }))).toBe("opted_out");
    // The STOP message itself (same instant) does not reopen anything.
    expect(denied(facts({ contact: { optedOutAt: hoursAgo(1), lastInboundAt: hoursAgo(1) } }))).toBe("opted_out");
  });

  it("after opt-out, a new customer message allows only a free-form service reply inside its window", () => {
    const wroteAgain = { optedOutAt: hoursAgo(2), lastInboundAt: hoursAgo(1) };
    expect(decideOutbound(facts({ contact: wroteAgain })).allow).toBe(true);
    expect(denied(facts({ kind: "template", purpose: "transactional", contact: wroteAgain, template: { status: "APPROVED", category: "UTILITY" } }))).toBe("opted_out");
    expect(denied(facts({ purpose: "marketing", contact: { ...wroteAgain, marketingConsent: "granted" } }))).toBe("opted_out");
    expect(denied(facts({ contact: { optedOutAt: hoursAgo(30), lastInboundAt: hoursAgo(25) } }))).toBe("outside_service_window");
  });

  it("enforces the weekly marketing frequency cap", () => {
    const f = facts({ kind: "template", purpose: "marketing", contact: { marketingConsent: "granted", marketingSentLast7d: 2 }, template: { status: "APPROVED", category: "MARKETING" } });
    expect(denied(f)).toBe("frequency_cap");
  });

  it("requires an approved campaign for bulk marketing", () => {
    const f = facts({ kind: "template", purpose: "marketing", isBulk: true, contact: { marketingConsent: "granted" }, template: { status: "APPROVED", category: "MARKETING" } });
    expect(denied(f)).toBe("bulk_requires_approval");
    expect(decideOutbound({ ...f, campaignApproved: true }).allow).toBe(true);
  });

  it("restricts sandbox traffic to registered test numbers", () => {
    const sandbox = facts({ brand: { status: "active", integrationState: "sandbox" } });
    expect(denied(sandbox)).toBe("sandbox_recipient_not_allowed");
    expect(decideOutbound({ ...sandbox, testRecipients: ["+919800000001"] })).toMatchObject({ allow: true, mode: "sandbox" });
    // Live brand but platform live mode off also counts as sandbox.
    expect(denied(facts({ platform: { liveMode: false, outboundPaused: false } }))).toBe("sandbox_recipient_not_allowed");
  });

  it("honours the platform emergency stop and disabled integrations first", () => {
    expect(denied(facts({ platform: { liveMode: true, outboundPaused: true } }))).toBe("platform_paused");
    expect(denied(facts({ brand: { status: "active", integrationState: "disabled" } }))).toBe("integration_disabled");
    expect(denied(facts({ brand: { status: "suspended", integrationState: "live" } }))).toBe("brand_inactive");
  });
});

describe("consent keywords", () => {
  it.each(["STOP", "stop.", " Unsubscribe ", "band karo", "बंद करो"])("%s is an opt-out", (t) => expect(detectConsentKeyword(t)).toBe("opt_out"));
  it.each(["START", "subscribe"])("%s is an opt-in", (t) => expect(detectConsentKeyword(t)).toBe("opt_in"));
  it.each(["please stop calling me after 6", "what is the price", "", null])("%s is not a keyword", (t) => expect(detectConsentKeyword(t)).toBeNull());
});

describe("phone normalisation", () => {
  it("normalises Indian mobile numbers", () => {
    expect(toE164("98111 22233")).toBe("+919811122233");
    expect(toE164("098111-22233")).toBe("+919811122233");
    expect(toE164("+44 7700 900123")).toBe("+447700900123");
    expect(toE164("0044 7700 900123")).toBe("+447700900123");
  });
  it("rejects numbers it cannot trust", () => {
    expect(toE164("12345")).toBeNull();
    expect(toE164("5811122233")).toBeNull(); // Indian mobiles start 6-9
  });
});
