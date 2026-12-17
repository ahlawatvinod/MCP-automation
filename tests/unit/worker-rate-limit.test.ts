import { describe, expect, it } from "vitest";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";

describe("per-brand outbound rate limiter", () => {
  it("allows up to the brand's rate per second, then asks the job to wait for the next window", async () => {
    let t = 10_000;
    const rl = new BrandRateLimiter(new MemoryCounterStore(), 1000, () => t);
    const results = [];
    for (let i = 0; i < 22; i++) results.push(await rl.take("brand-a", 20));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
    const denied = results.find((r) => !r.allowed)!;
    expect(denied.retryInMs).toBeGreaterThanOrEqual(1000);
    expect(denied.retryInMs).toBeLessThan(2000);
    t += 1000;
    expect((await rl.take("brand-a", 20)).allowed).toBe(true);
  });

  it("keeps brands independent", async () => {
    const rl = new BrandRateLimiter(new MemoryCounterStore(), 1000, () => 5_000);
    for (let i = 0; i < 20; i++) await rl.take("brand-a", 20);
    expect((await rl.take("brand-a", 20)).allowed).toBe(false);
    expect((await rl.take("brand-b", 20)).allowed).toBe(true);
  });
});
