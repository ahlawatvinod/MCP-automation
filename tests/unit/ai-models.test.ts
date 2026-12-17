import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeSupportAI } from "../../apps/api/src/ai/claude.ts";
import { AnthropicClientCache } from "../../apps/api/src/ai/client-cache.ts";
import { AiError, classifyAiError, redact } from "../../apps/api/src/ai/errors.ts";
import { allowedModels, estimateCostMicroUsd } from "../../apps/api/src/ai/models.ts";
import { raises } from "../../apps/api/src/services/ai-settings.ts";

const t = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite });

describe("model table and cost estimates", () => {
  it("prices tokens per million (micro-USD per token)", () => {
    expect(estimateCostMicroUsd("claude-opus-5-5", "claude-opus-5-5", t(1_000_000, 0)).micro_usd).toBe(4_000_000);
    expect(estimateCostMicroUsd("claude-opus-5-5", "claude-opus-5-5", t(0, 1_000_000)).micro_usd).toBe(20_000_000);
    expect(estimateCostMicroUsd("claude-sonnet-5-5", "claude-sonnet-5-5", t(1000, 100, 1000)).micro_usd).toBe(2000 + 1000 + 100);
    expect(estimateCostMicroUsd("claude-fable-5-2", "claude-fable-5-2", t(1000, 1000)).micro_usd).toBe(48_000);
    // Cache writes (5 minutes) cost 1.25x input.
    expect(estimateCostMicroUsd("claude-opus-5-5", "claude-opus-5-5", t(0, 0, 0, 1000)).micro_usd).toBe(5000);
  });
  it("uses Haiku's long-prompt price above 100K prompt tokens", () => {
    expect(estimateCostMicroUsd("claude-haiku-5-5", "claude-haiku-5-5", t(100_000, 1000)).micro_usd).toBe(10_000 + 500);
    expect(estimateCostMicroUsd("claude-haiku-5-5", "claude-haiku-5-5", t(100_001, 1000)).micro_usd).toBe(Math.round(100_001 * 0.5 + 2500));
  });
  it("prices an unknown served model (fallback) at the requested model's rate", () => {
    expect(estimateCostMicroUsd("claude-opus-4-8", "claude-opus-5-5", t(1000, 0))).toEqual({ micro_usd: 4000, priced_as: "claude-opus-5-5" });
  });
  it("hides premium models unless allowed", () => {
    expect(allowedModels(false).map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(allowedModels(true).map((m) => m.id)).toContain("claude-fable-5-2");
  });
});

describe("which settings changes need approval", () => {
  it("flags changes that can raise spend or risk", () => {
    expect(raises("model", "claude-haiku-5-5", "claude-opus-5-5")).toBe(true);
    expect(raises("model", "claude-opus-5-5", "claude-sonnet-5-5")).toBe(false);
    expect(raises("effort", "low", "high")).toBe(true);
    expect(raises("effort", "high", "medium")).toBe(false);
    expect(raises("monthly_budget_usd", 10, 20)).toBe(true);
    expect(raises("monthly_budget_usd", 20, 10)).toBe(false);
    expect(raises("daily_budget_usd", null, 5)).toBe(false);
    expect(raises("daily_budget_usd", 5, null)).toBe(true);
    expect(raises("enabled", false, true)).toBe(true);
    expect(raises("enabled", true, false)).toBe(false);
    expect(raises("min_confidence", 0.8, 0.5)).toBe(true);
  });
});

describe("error classification", () => {
  it("maps SDK errors and redacts keys", () => {
    const key = "sk-ant-api03-secretsecretsecret";
    const auth = classifyAiError(new Anthropic.AuthenticationError(401, {}, `invalid key ${key}`, new Headers()), [key]);
    expect(auth).toMatchObject({ code: "auth", status: 401, transient: false });
    expect(auth.message).not.toContain(key);
    expect(classifyAiError(new Anthropic.RateLimitError(429, {}, "slow down", new Headers()))).toMatchObject({ code: "rate_limited", transient: true });
    expect(classifyAiError(new Anthropic.APIConnectionTimeoutError())).toMatchObject({ code: "timeout", transient: true });
    expect(classifyAiError(new Anthropic.InternalServerError(500, {}, "boom", new Headers()))).toMatchObject({ code: "server_error" });
    expect(classifyAiError(new AiError("no_key", "none"))).toMatchObject({ code: "no_key" });
    expect(classifyAiError(new Error("weird"))).toMatchObject({ code: "unknown" });
    expect(redact("leaked sk-ant-abc_DEF-123 here")).toBe("leaked [redacted] here");
  });
});

describe("client cache", () => {
  it("keeps one client per key and drops a brand's old client on rotation", () => {
    const built: string[] = [];
    const cache = new AnthropicClientCache({ timeoutMs: 1000, factory: (k) => (built.push(k), ({ k }) as unknown as Anthropic) });
    const a = cache.get("key-one", "brand-a");
    expect(cache.get("key-one", "brand-b")).toBe(a);
    cache.get("key-two", "brand-a");
    expect(cache.size).toBe(2); // brand-b still uses key-one
    cache.get("key-two", "brand-b");
    expect(cache.size).toBe(1);
    cache.invalidate("key-two");
    expect(cache.size).toBe(0);
    expect(built).toEqual(["key-one", "key-two"]);
  });
});

describe("ClaudeSupportAI", () => {
  function client(response: Record<string, unknown>, seen: Record<string, unknown>[] = []) {
    return { beta: { messages: { parse: async (p: Record<string, unknown>) => (seen.push(p), response) } } } as unknown as Anthropic;
  }
  const input = { brandName: "Acme", history: [{ role: "customer" as const, text: "Hi" }], knowledge: [{ id: "d1", title: "Hours", content: "9-5" }] };

  it("sends the per-call model and effort with fallbacks, and returns usage", async () => {
    const seen: Record<string, unknown>[] = [];
    const ai = new ClaudeSupportAI({
      model: "claude-opus-5-5",
      effort: "low",
      client: client({
        model: "claude-sonnet-5-5", stop_reason: "end_turn", _request_id: "req_1", content: [],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: null, cache_creation_input_tokens: 3, iterations: [{ type: "fallback_message" }] },
        parsed_output: { reply: "Open 9-5", intent: "hours", confidence: 0.9, needs_human: false, cited_doc_ids: ["d1", "zz"] },
      }, seen),
    });
    const r = await ai.generateSupportReply(input, { model: "claude-sonnet-5-5", effort: "medium" });
    expect(seen[0]).toMatchObject({ model: "claude-sonnet-5-5", betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
    expect(r).toMatchObject({ reply: "Open 9-5", cited_doc_ids: ["d1"], stop: null });
    expect(r.usage).toEqual({ model_requested: "claude-sonnet-5-5", model_served: "claude-sonnet-5-5", request_id: "req_1", input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 3, stop_reason: "end_turn", fallback_used: true });
  });

  it("hands refusals to a person and reports the stop reason", async () => {
    const ai = new ClaudeSupportAI({ model: "claude-opus-5-5", effort: "low", client: client({ model: "claude-opus-5-5", stop_reason: "refusal", content: [], usage: { input_tokens: 1, output_tokens: 0 }, parsed_output: null }) });
    const r = await ai.generateSupportReply(input);
    expect(r).toMatchObject({ reply: "", needs_human: true, stop: "refusal" });
  });

  it("refuses to call without a key", async () => {
    const ai = new ClaudeSupportAI({ model: "claude-opus-5-5", effort: "low" });
    await expect(ai.generateSupportReply(input)).rejects.toMatchObject({ code: "no_key" });
  });
});
