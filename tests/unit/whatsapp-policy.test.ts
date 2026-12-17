import { describe, expect, it } from "vitest";
import { detectConsentKeyword, metaErrorHandling } from "@mikxx/core";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";

describe("Meta error handling", () => {
  it("backs off on rate limits with capped exponential delays and bounded attempts", () => {
    expect(metaErrorHandling(130429, 0)).toMatchObject({ action: "retry", reason: "throughput", delayMs: 2000, scope: "phone", maxAttempts: 6 });
    expect(metaErrorHandling(130429, 10)).toMatchObject({ delayMs: 60_000 });
    expect(metaErrorHandling(131056, 1)).toMatchObject({ action: "retry", reason: "pair_rate_limit", delayMs: 20_000, scope: "recipient" });
    expect(metaErrorHandling(131048, 0)).toMatchObject({ action: "retry", reason: "spam_rate_limit", delayMs: 900_000, maxAttempts: 3 });
    expect(metaErrorHandling(131048, 9)).toMatchObject({ delayMs: 4 * 3600_000 });
    expect(metaErrorHandling(80007, 0)).toMatchObject({ action: "retry", reason: "rate_limit" });
  });

  it("fails permanent errors, flags re-engagement and marketing opt-outs", () => {
    expect(metaErrorHandling(131047)).toEqual({ action: "fail", reason: "reengagement_required", needsTemplate: true });
    expect(metaErrorHandling(131026)).toEqual({ action: "fail", reason: "undeliverable" });
    expect(metaErrorHandling(131050)).toEqual({ action: "fail", reason: "user_stopped_marketing", marketingOptOut: true });
    expect(metaErrorHandling(100)).toEqual({ action: "fail", reason: "meta_error_100" });
    expect(metaErrorHandling(null)).toEqual({ action: "fail", reason: "unknown_error" });
  });
});

describe("brand consent keywords", () => {
  it("adds brand keywords to the built-in lists; opt-out wins a tie; junk entries are ignored", () => {
    const extra = { optOut: ["Nahi Chahiye", "", 42, "  remove me  "], optIn: ["haan bhejo", "remove me"] };
    expect(detectConsentKeyword("nahi chahiye!", extra)).toBe("opt_out");
    expect(detectConsentKeyword("remove me", extra)).toBe("opt_out");
    expect(detectConsentKeyword("Haan bhejo", extra)).toBe("opt_in");
    expect(detectConsentKeyword("STOP", extra)).toBe("opt_out");
    expect(detectConsentKeyword("nahi chahiye")).toBeNull();
  });
});

describe("outbound lane cooldown", () => {
  it("holds a brand after a throughput error until the cooldown ends", async () => {
    let now = 1_000_000;
    const limiter = new BrandRateLimiter(new MemoryCounterStore(() => now), 1000, () => now);
    expect((await limiter.take("a", 10)).allowed).toBe(true);
    await limiter.cooldown("a", 3000);
    const held = await limiter.take("a", 10);
    expect(held.allowed).toBe(false);
    expect(held.retryInMs).toBeGreaterThanOrEqual(3000);
    expect((await limiter.take("b", 10)).allowed).toBe(true);
    now += 3001;
    expect((await limiter.take("a", 10)).allowed).toBe(true);
  });
});
