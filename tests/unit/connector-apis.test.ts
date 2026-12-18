import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { littleText, paymentSummary, rfc822, stripeMode, verifyRazorpay, verifyStripe } from "../../apps/api/src/services/connector-apis.ts";

describe("connector API helpers", () => {
  it("builds a plain-text RFC 822 message with encoded non-ASCII headers", () => {
    const m = rfc822({ from: "a@b.example", fromName: 'Café "Bar"', to: "c@d.example", subject: "Hello", text: "Line 1\nZürich" });
    const [head, body] = m.split("\r\n\r\n");
    expect(head).toContain(`From: =?UTF-8?B?${Buffer.from("Café Bar").toString("base64")}?= <a@b.example>`);
    expect(head).toContain("Subject: Hello");
    expect(head).toContain("Content-Transfer-Encoding: base64");
    expect(Buffer.from(body!.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("Line 1\nZürich");
  });

  it("escapes LinkedIn little-text characters", () => {
    expect(littleText("Hi (all) @team #launch *now* [x] {y} <z> a|b c\\d e_f ~g")).toBe("Hi \\(all\\) \\@team \\#launch \\*now\\* \\[x\\] \\{y\\} \\<z\\> a\\|b c\\\\d e\\_f \\~g");
  });

  it("verifies Razorpay signatures over the raw body", () => {
    const raw = Buffer.from('{"event":"payment.captured"}');
    const sig = createHmac("sha256", "whsec").update(raw).digest("hex");
    expect(verifyRazorpay("whsec", raw, sig)).toBe(true);
    expect(verifyRazorpay("other", raw, sig)).toBe(false);
    expect(verifyRazorpay("whsec", raw, "nothex")).toBe(false);
    expect(verifyRazorpay("whsec", raw, undefined)).toBe(false);
  });

  it("verifies Stripe signatures with any v1 and a 5-minute tolerance", () => {
    const raw = Buffer.from('{"id":"evt_1"}');
    const now = new Date("2026-12-18T10:00:00Z");
    const t = Math.floor(now.getTime() / 1000);
    const v1 = (ts: number, s = "whsec") => createHmac("sha256", s).update(`${ts}.${raw.toString()}`).digest("hex");
    expect(verifyStripe("whsec", raw, `t=${t},v1=${v1(t, "old")},v1=${v1(t)}`, now)).toBe("ok");
    expect(verifyStripe("whsec", raw, `t=${t - 301},v1=${v1(t - 301)}`, now)).toBe("stale");
    expect(verifyStripe("whsec", raw, `t=${t},v1=${v1(t, "old")}`, now)).toBe("bad");
    expect(verifyStripe("whsec", raw, `t=${t}`, now)).toBe("missing");
    expect(verifyStripe("whsec", raw, undefined, now)).toBe("missing");
  });

  it("summarises payment events without customer details", () => {
    const rzp = paymentSummary("razorpay", { event: "payment.captured", payload: { payment: { entity: { id: "pay_1", amount: 100, currency: "INR", status: "captured", email: "x@y.example", contact: "+91999" } } } });
    expect(rzp).toEqual({ id: null, type: "payment.captured", object_id: "pay_1", amount: 100, currency: "INR", status: "captured" });
    const st = paymentSummary("stripe", { id: "evt_1", type: "payment_intent.succeeded", data: { object: { id: "pi_1", amount: 500, currency: "usd", status: "succeeded", receipt_email: "x@y.example" } } });
    expect(st).toEqual({ id: "evt_1", type: "payment_intent.succeeded", object_id: "pi_1", amount: 500, currency: "usd", status: "succeeded" });
    expect(stripeMode("rk_test_abc")).toBe("test");
    expect(stripeMode("sk_live_abc")).toBe("live");
    expect(stripeMode("pk_test_abc")).toBe("unknown");
  });
});
