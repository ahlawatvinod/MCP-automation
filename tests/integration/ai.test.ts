import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateApiKey } from "@mikxx/core";
import { ClaudeSupportAI } from "../../apps/api/src/ai/claude.ts";
import { AnthropicClientCache } from "../../apps/api/src/ai/client-cache.ts";
import type { SupportAI } from "../../apps/api/src/deps.ts";
import { resolveAnthropicKey } from "../../apps/api/src/services/ai-support.ts";
import { setAnthropicProbe } from "../../apps/api/src/services/integrations.ts";
import { storePlatformSecret } from "../../apps/api/src/services/platform-secrets.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { receive, whatsappBrand } from "./worker-a-fixtures.ts";

let h: Harness;
let fakeAi: SupportAI;
const baseConfig = () => ({ ...h.deps.config });
let savedConfig: Harness["deps"]["config"];
beforeAll(async () => {
  h = await startHarness();
  fakeAi = h.deps.ai;
  savedConfig = baseConfig();
});
afterAll(async () => {
  setAnthropicProbe(null);
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  h.meta.calls = [];
  h.ai.replies = [];
  h.ai.inputs = [];
  h.ai.calls = [];
  h.ai.usage = { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0 };
  h.deps.ai = fakeAi;
  h.deps.config = { ...savedConfig };
  h.clock.now = new Date();
  setAnthropicProbe(null);
});

const FROM = "919800000001";
const BRAND_KEY = "sk-ant-brand-key-0123456789abcdef";
const PLATFORM_KEY = "sk-ant-platform-key-0123456789abcdef";
const ENV_KEY = "sk-ant-env-key-0123456789abcdef";

/** A fake Anthropic client: records which key built it and answers like messages.parse. */
function fakeClaude(behaviour: (key: string) => unknown = () => ({ reply: "We open at 9am.", intent: "hours", confidence: 0.95, needs_human: false, cited_doc_ids: [] })) {
  const keys: string[] = [];
  const factory = (apiKey: string) => {
    keys.push(apiKey);
    return {
      beta: {
        messages: {
          parse: async (params: { model: string }) => {
            const out = behaviour(apiKey);
            if (out instanceof Error) throw out;
            return {
              id: "msg_fake",
              model: params.model,
              stop_reason: "end_turn",
              _request_id: "req_123",
              content: [],
              usage: { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, iterations: null },
              parsed_output: out,
            };
          },
        },
      },
    } as unknown as Anthropic;
  };
  const clients = new AnthropicClientCache({ timeoutMs: 1000, factory });
  return { ai: new ClaudeSupportAI({ model: "claude-opus-5-5", effort: "low", clients }), keys, clients };
}

async function usageRows(brandId: string) {
  return (await h.owner.query("SELECT * FROM ai_usage WHERE brand_id = $1 ORDER BY id", [brandId])).rows;
}
async function escalations(brandId: string) {
  return (await h.owner.query("SELECT reason, details FROM escalations WHERE brand_id = $1 ORDER BY created_at", [brandId])).rows;
}
async function auditCount(action: string, brandId: string) {
  return (await h.owner.query("SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND brand_id = $2", [action, brandId])).rows[0].n as number;
}
async function machineKey(brandId: string, scopes: string[]) {
  const k = generateApiKey("mcp");
  await h.owner.query("INSERT INTO api_keys (brand_id, name, prefix, key_hash, scopes, client_kind) VALUES ($1,'mcp',$2,$3,$4,'mcp')", [brandId, k.prefix, k.hash, scopes]);
  return bearer(k.key);
}
async function setSettings(brandId: string, cols: Record<string, unknown>) {
  const keys = Object.keys(cols);
  await h.owner.query(
    `INSERT INTO ai_settings (brand_id, enabled, model, effort, min_confidence, monthly_budget_usd) VALUES ($1, true, 'claude-opus-5-5', 'low', 0.6, 25)
     ON CONFLICT (brand_id) DO NOTHING`,
    [brandId],
  );
  await h.owner.query(`UPDATE ai_settings SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE brand_id = $1`, [brandId, ...keys.map((k) => cols[k])]);
}

describe("key resolution", () => {
  it("uses the brand key, then the platform key, then the env key, and reports only source and fingerprint", async () => {
    const b = await whatsappBrand(h, "acme");
    const f = fakeClaude();
    h.deps.ai = f.ai;

    // No key anywhere: no Claude call, a person takes over.
    let info = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth });
    expect(info.json().key).toEqual({ source: "none", fingerprint: null });
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    expect(f.keys).toHaveLength(0);
    expect((await escalations(b.brandId))[0].reason).toBe("ai_unavailable");
    expect((await usageRows(b.brandId))[0]).toMatchObject({ outcome: "no_key", key_source: "none" });

    // Env key.
    h.deps.config = { ...h.deps.config, ANTHROPIC_API_KEY: ENV_KEY };
    expect((await resolveAnthropicKey(h.deps, b.brandId)).source).toBe("env");
    // Platform vault key wins over env.
    await h.deps.db.platform((tx) => storePlatformSecret(tx, h.deps, "anthropic.api_key", PLATFORM_KEY, { actorId: null }));
    info = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth });
    expect(info.json().key.source).toBe("platform");
    expect(info.json().key.fingerprint).toMatch(/^…cdef \([0-9a-f]{8}\)$/);
    // Brand vault key wins over both.
    const stored = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/credentials`, headers: b.auth, payload: { provider: "anthropic", secret: BRAND_KEY, environment: "sandbox" } });
    expect(stored.statusCode).toBe(201);
    info = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth });
    expect(info.json().key.source).toBe("brand");
    for (const k of [BRAND_KEY, PLATFORM_KEY, ENV_KEY]) expect(info.body).not.toContain(k);

    await h.owner.query("UPDATE conversations SET status = 'open' WHERE brand_id = $1", [b.brandId]);
    await h.owner.query("UPDATE escalations SET status = 'resolved' WHERE brand_id = $1", [b.brandId]);
    const out = await receive(h, b.pnid, FROM, "wamid.2", "What time do you open?");
    expect(out[0]).toMatchObject({ handled: "ai_replied" });
    expect(f.keys).toEqual([BRAND_KEY]);
    const rows = await usageRows(b.brandId);
    expect(rows.at(-1)).toMatchObject({ outcome: "ok", key_source: "brand", model_requested: "claude-opus-5-5", model_served: "claude-opus-5-5", request_id: "req_123", input_tokens: 2000, output_tokens: 100, cache_read_tokens: 500 });
    // 2000 x $4 + 100 x $20 + 500 x $0.20 per MTok = 10100 micro-USD (estimate).
    expect(Number(rows.at(-1).cost_micro_usd)).toBe(10100);
    expect(JSON.stringify(rows)).not.toContain(BRAND_KEY);
  });

  it("drops the cached client when the brand's key is rotated", async () => {
    const b = await whatsappBrand(h, "acme");
    const f = fakeClaude();
    h.deps.ai = f.ai;
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/credentials`, headers: b.auth, payload: { provider: "anthropic", secret: BRAND_KEY, environment: "sandbox" } });
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/credentials`, headers: b.auth, payload: { provider: "anthropic", secret: BRAND_KEY + "-rotated", environment: "sandbox" } });
    await receive(h, b.pnid, FROM, "wamid.2", "And on Sunday?");
    expect(f.keys).toEqual([BRAND_KEY, BRAND_KEY + "-rotated"]);
    expect(f.clients.size).toBe(1);
  });
});

describe("settings and approvals", () => {
  it("lowers at once, files an approval for pricier models and bigger budgets, and needs another person to approve", async () => {
    const b = await whatsappBrand(h, "acme");
    const url = `/v1/brands/${b.brandId}/ai`;
    const cheaper = await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { model: "claude-haiku-5-5", monthly_budget_usd: 10, effort: "low" } });
    expect(cheaper.statusCode).toBe(200);
    expect(cheaper.json()).toMatchObject({ applied: expect.arrayContaining(["model", "monthly_budget_usd"]), pending: [], approval_id: null });
    expect(cheaper.json().settings).toMatchObject({ model: "claude-haiku-5-5", monthly_budget_usd: 10, version: 1 });

    const pricier = await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { model: "claude-sonnet-5-5", monthly_budget_usd: 50, min_confidence: 0.8 } });
    expect(pricier.statusCode).toBe(202);
    expect(pricier.json()).toMatchObject({ applied: ["min_confidence"], pending: ["model", "monthly_budget_usd"], approval_required: true });
    const approvalId = pricier.json().approval_id;
    let now = (await h.app.inject({ method: "GET", url, headers: b.auth })).json();
    expect(now.settings).toMatchObject({ model: "claude-haiku-5-5", monthly_budget_usd: 10, min_confidence: 0.8, version: 2 });
    expect(now.pending_approval).toMatchObject({ id: approvalId, changes: { model: "claude-sonnet-5-5", monthly_budget_usd: 50 } });

    const self = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approvalId}/decision`, headers: b.auth, payload: { decision: "approve" } });
    expect(self.statusCode).toBe(403);
    const other = await createUser(h, "admin2@acme.test");
    await addMember(h, other.id, b.brandId, "brand_admin");
    const ok = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${approvalId}/decision`, headers: bearer(other.token), payload: { decision: "approve" } });
    expect(ok.statusCode).toBe(200);
    now = (await h.app.inject({ method: "GET", url, headers: b.auth })).json();
    expect(now.settings).toMatchObject({ model: "claude-sonnet-5-5", monthly_budget_usd: 50, version: 3 });
    expect(now.pending_approval).toBeNull();
    expect(await auditCount("ai.settings_updated", b.brandId)).toBe(3);

    // Model calls use the brand's settings.
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    expect(h.ai.calls[0]).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", brandId: b.brandId });
  });

  it("offers premium models only when the platform owner allows them, and rejects unknown models and efforts", async () => {
    const b = await whatsappBrand(h, "acme");
    const url = `/v1/brands/${b.brandId}/ai`;
    const fable = await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { model: "claude-fable-5-2" } });
    expect(fable.statusCode).toBe(422);
    expect(fable.json().error.code).toBe("policy.ai_model_not_allowed");
    expect((await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { model: "claude-made-up" } })).statusCode).toBe(422);
    expect((await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { effort: "max" } })).statusCode).toBe(400);

    const root = await createUser(h, "root@mikxx.test", { superadmin: true });
    expect((await h.app.inject({ method: "PUT", url: "/v1/admin/ai/settings", headers: b.auth, payload: { allow_premium_models: true } })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "PUT", url: "/v1/admin/ai/settings", headers: bearer(root.token), payload: { allow_premium_models: true } })).statusCode).toBe(200);
    const again = await h.app.inject({ method: "PUT", url, headers: b.auth, payload: { model: "claude-fable-5-2" } });
    expect(again.statusCode).toBe(202);
    expect(again.json().pending).toEqual(["model"]);
  });

  it("machine clients cannot change AI settings; disabling applies at once and hands conversations to people", async () => {
    const b = await whatsappBrand(h, "acme");
    const key = await machineKey(b.brandId, ["brand.read", "kb.read", "kb.write"]);
    expect((await h.app.inject({ method: "PUT", url: `/v1/brands/${b.brandId}/ai`, headers: key, payload: { enabled: false } })).statusCode).toBe(403);
    const off = await h.app.inject({ method: "PUT", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth, payload: { enabled: false } });
    expect(off.statusCode).toBe(200);
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    expect(h.ai.inputs).toHaveLength(0);
    expect((await escalations(b.brandId))[0].reason).toBe("ai_unavailable");
    expect((await usageRows(b.brandId))[0].outcome).toBe("disabled");
    // Turning it back on raises spend: approval.
    const on = await h.app.inject({ method: "PUT", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth, payload: { enabled: true } });
    expect(on.statusCode).toBe(202);
  });
});

describe("budgets", () => {
  it("warns at 80%, then stops calling Claude and escalates with ai_budget_exceeded, auditing once per day", async () => {
    h.clock.now = new Date("2026-12-10T10:00:00Z");
    const b = await whatsappBrand(h, "acme");
    // FakeAI reports 1000 input + 200 output tokens: 8000 micro-USD on Opus 5.5.
    await setSettings(b.brandId, { monthly_budget_usd: 0.01 });
    const first = await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    expect(first[0]).toMatchObject({ handled: "ai_replied" });
    expect(await auditCount("ai.budget_warning", b.brandId)).toBe(1);
    let info = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth })).json();
    expect(info.budget).toMatchObject({ state: "warning", month_spent_usd: 0.008, month_cap_usd: 0.01, estimate: true });

    await receive(h, b.pnid, FROM, "wamid.2", "And on Saturday?");
    expect(h.ai.inputs).toHaveLength(2);
    expect(await auditCount("ai.budget_reached", b.brandId)).toBe(1);

    const blocked = await receive(h, b.pnid, FROM, "wamid.3", "And on Sunday?");
    expect(blocked[0]).toMatchObject({ handled: "escalated_ai_budget_exceeded" });
    expect(h.ai.inputs).toHaveLength(2);
    await receive(h, b.pnid, "919800000002", "wamid.4", "Do you deliver?");
    expect(h.ai.inputs).toHaveLength(2);
    expect((await escalations(b.brandId)).map((e) => e.reason)).toEqual(["ai_budget_exceeded", "ai_budget_exceeded"]);
    expect((await usageRows(b.brandId)).map((r) => r.outcome)).toEqual(["ok", "ok", "budget_blocked", "budget_blocked"]);
    expect(await auditCount("ai.budget_blocked", b.brandId)).toBe(1);
    // Nothing was sent to the blocked customers.
    expect(h.meta.calls.filter((c) => c.method === "sendWhatsApp")).toHaveLength(2);
    info = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth })).json();
    expect(info.budget).toMatchObject({ state: "exceeded", blocked_by: "monthly" });

    // Next day, same month: still over the monthly cap, audited once more.
    h.clock.now = new Date("2026-12-11T10:00:00Z");
    await receive(h, b.pnid, "919800000003", "wamid.5", "Hello, open today?");
    expect(h.ai.inputs).toHaveLength(2);
    expect(await auditCount("ai.budget_blocked", b.brandId)).toBe(2);
  });

  it("a daily cap blocks for the rest of the day; a zero budget means people handle everything", async () => {
    const b = await whatsappBrand(h, "acme");
    await setSettings(b.brandId, { daily_budget_usd: 0.01 });
    h.ai.usage = { input_tokens: 10000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0 };
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    await receive(h, b.pnid, FROM, "wamid.2", "And on Saturday?");
    expect(h.ai.inputs).toHaveLength(1);
    expect((await usageRows(b.brandId)).map((r) => r.outcome)).toEqual(["ok", "budget_blocked"]);

    const c = await whatsappBrand(h, "zero");
    await setSettings(c.brandId, { monthly_budget_usd: 0 });
    await receive(h, c.pnid, FROM, "wamid.z1", "What time do you open?");
    expect(h.ai.inputs).toHaveLength(1);
    expect((await escalations(c.brandId))[0].reason).toBe("ai_unavailable");
    expect((await usageRows(c.brandId))[0].outcome).toBe("disabled");
  });
});

describe("failure handling", () => {
  it("opens the breaker after 5 consecutive failures, skips Claude while open, and closes after a good call", async () => {
    const b = await whatsappBrand(h, "acme");
    let calls = 0;
    h.deps.ai = { available: true, generateSupportReply: async () => { calls++; throw Object.assign(new Error("529 overloaded"), { status: 529 }); } };
    for (let i = 0; i < 5; i++) {
      await receive(h, b.pnid, `91980000010${i}`, `wamid.f${i}`, "What time do you open?");
      h.clock.now = new Date(h.clock.now.getTime() + 30_000);
    }
    expect(calls).toBe(5);
    expect((await usageRows(b.brandId)).every((r) => r.outcome === "error" && r.error_code === "server_error")).toBe(true);
    let info = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth })).json();
    expect(info.breaker).toMatchObject({ state: "open", consecutive_failures: 5, last_error_code: "server_error" });

    await receive(h, b.pnid, "919800000200", "wamid.o1", "What time do you open?");
    expect(calls).toBe(5);
    expect((await usageRows(b.brandId)).at(-1).outcome).toBe("breaker_open");
    expect((await escalations(b.brandId)).at(-1)).toMatchObject({ reason: "ai_unavailable", details: { breaker: "open" } });

    // After the cooldown one trial call goes through; success closes the breaker.
    h.clock.now = new Date(h.clock.now.getTime() + 5 * 60_000);
    h.deps.ai = fakeAi;
    const trial = await receive(h, b.pnid, FROM, "wamid.t1", "What time do you open?");
    expect(trial[0]).toMatchObject({ handled: "ai_replied" });
    info = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth })).json();
    expect(info.breaker.state).toBe("closed");
  });

  it("a failed half-open trial re-opens the breaker", async () => {
    const b = await whatsappBrand(h, "acme");
    let calls = 0;
    h.deps.ai = { available: true, generateSupportReply: async () => { calls++; throw Object.assign(new Error("timeout"), { code: "timeout" }); } };
    for (let i = 0; i < 5; i++) await receive(h, b.pnid, `91980000030${i}`, `wamid.g${i}`, "Hi, open?");
    h.clock.now = new Date(h.clock.now.getTime() + 6 * 60_000);
    await receive(h, b.pnid, "919800000400", "wamid.g9", "Hi, open?");
    expect(calls).toBe(6);
    await receive(h, b.pnid, "919800000401", "wamid.g10", "Hi, open?");
    expect(calls).toBe(6);
  });

  it("a 401 marks the brand's Anthropic integration failing with a redacted message and drops the client", async () => {
    const b = await whatsappBrand(h, "acme");
    const f = fakeClaude((key) => new Anthropic.AuthenticationError(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${key}` } }, `invalid x-api-key ${key}`, new Headers()));
    h.deps.ai = f.ai;
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/credentials`, headers: b.auth, payload: { provider: "anthropic", secret: BRAND_KEY, environment: "sandbox" } });
    await receive(h, b.pnid, FROM, "wamid.1", "What time do you open?");
    const integ = (await h.owner.query("SELECT status, last_test_result FROM integrations WHERE brand_id = $1 AND provider = 'anthropic'", [b.brandId])).rows[0];
    expect(integ.status).toBe("failing");
    expect(integ.last_test_result).toMatchObject({ ok: false, error: "auth", http_status: 401, credential_source: "brand" });
    expect(JSON.stringify(integ.last_test_result)).not.toContain(BRAND_KEY);
    expect(JSON.stringify(integ.last_test_result)).toContain("[redacted]");
    const esc = await escalations(b.brandId);
    expect(esc[0]).toMatchObject({ reason: "ai_unavailable", details: { error: "auth" } });
    expect(JSON.stringify(esc)).not.toContain(BRAND_KEY);
    expect((await usageRows(b.brandId))[0]).toMatchObject({ outcome: "error", error_code: "auth" });
    expect(f.clients.size).toBe(0);
    expect(await auditCount("ai.auth_failed", b.brandId)).toBe(1);
    expect(h.meta.calls.filter((c) => c.method === "sendWhatsApp")).toHaveLength(0);
  });

  it("a refusal is recorded and handed to a person, never sent", async () => {
    const b = await whatsappBrand(h, "acme");
    h.ai.replies.push({ reply: "", intent: "unknown", confidence: 0, needs_human: true, cited_doc_ids: [], stop: "refusal" });
    await receive(h, b.pnid, FROM, "wamid.1", "Something odd");
    expect((await usageRows(b.brandId))[0].outcome).toBe("refusal");
    expect((await escalations(b.brandId))[0].reason).toBe("model_flagged");
    expect(h.meta.calls.filter((c) => c.method === "sendWhatsApp")).toHaveLength(0);
  });
});

describe("connection test", () => {
  it("tests the resolved key on the brand's model and records the result without exposing the key", async () => {
    const b = await whatsappBrand(h, "acme");
    const seen: { key: string; model: string }[] = [];
    setAnthropicProbe(async (key, model) => {
      seen.push({ key, model });
      return { id: model };
    });
    const none = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/ai/test`, headers: b.auth });
    expect(none.json()).toMatchObject({ ok: false, status: "not_configured", result: { error: "no_credential", credential_source: "none" } });

    await h.deps.db.platform((tx) => storePlatformSecret(tx, h.deps, "anthropic.api_key", PLATFORM_KEY, { actorId: null, environment: "live" }));
    await h.app.inject({ method: "PUT", url: `/v1/brands/${b.brandId}/ai`, headers: b.auth, payload: { model: "claude-haiku-5-5" } });
    const ok = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/ai/test`, headers: b.auth });
    expect(ok.json()).toMatchObject({ ok: true, status: "sandbox_verified", result: { credential_source: "platform", model: "claude-haiku-5-5" } });
    expect(ok.body).not.toContain(PLATFORM_KEY);
    expect(seen).toEqual([{ key: PLATFORM_KEY, model: "claude-haiku-5-5" }]);

    setAnthropicProbe(async (key) => {
      throw new Anthropic.AuthenticationError(401, {}, `bad key ${key}`, new Headers());
    });
    const bad = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/ai/test`, headers: b.auth });
    expect(bad.json()).toMatchObject({ ok: false, status: "failing", result: { error: "auth", http_status: 401 } });
    expect(bad.body).not.toContain(PLATFORM_KEY);
  });

  it("appears in the brand setup wizard with masked values and can be configured there", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.deps.db.platform((tx) => storePlatformSecret(tx, h.deps, "anthropic.api_key", PLATFORM_KEY, { actorId: null }));
    const list = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/setup`, headers: b.auth });
    expect(list.statusCode).toBe(200);
    const item = list.json().items.find((i: { id: string }) => i.id === "ai");
    expect(item.status).toMatchObject({ state: "connected", masked: { key_source: "platform", model: "claude-opus-5-5", budget: "ok", breaker: "closed" } });
    expect(item.actions.map((a: { id: string }) => a.id)).toEqual(["configure", "test"]);
    expect(list.body).not.toContain(PLATFORM_KEY);
    const run = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/setup/ai/configure`, headers: b.auth, payload: { input: { model: "claude-haiku-5-5", monthly_budget_usd: "5" } } });
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({ ok: true, state: "connected" });
    const raise = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/setup/ai/configure`, headers: b.auth, payload: { input: { monthly_budget_usd: "50" } } });
    expect(raise.statusCode).toBe(202);
    expect(raise.json()).toMatchObject({ state: "pending_approval", approval_required: true });
  });
});

describe("approved knowledge only", () => {
  it("machine-written documents stay drafts until a person publishes them, and only published ones reach Claude", async () => {
    const b = await whatsappBrand(h, "acme");
    const key = await machineKey(b.brandId, ["kb.read", "kb.write"]);
    const url = `/v1/brands/${b.brandId}/kb/documents`;
    const created = await h.app.inject({ method: "POST", url, headers: key, payload: { title: "Opening hours", content: "We open at 10am on Sundays.", status: "published" } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ status: "draft", review_required: true, approved_by: null });
    const docId = created.json().id;

    const search = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/kb/search?q=sundays`, headers: b.auth });
    expect(search.json().items).toHaveLength(0);
    await receive(h, b.pnid, FROM, "wamid.1", "Do you open on Sundays?");
    expect((h.ai.inputs[0] as { knowledge: unknown[] }).knowledge).toHaveLength(0);

    // A machine cannot publish, through the publish route or an update.
    expect((await h.app.inject({ method: "POST", url: `${url}/${docId}/publish`, headers: key })).statusCode).toBe(403);
    const sneaky = await h.app.inject({ method: "PUT", url: `${url}/${docId}`, headers: key, payload: { status: "published" } });
    expect(sneaky.json()).toMatchObject({ status: "draft", review_required: true });

    const pub = await h.app.inject({ method: "POST", url: `${url}/${docId}/publish`, headers: b.auth });
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({ status: "published", approved_by: b.admin.id });
    expect(pub.json().approved_at).toBeTruthy();

    h.ai.replies.push({ reply: "We open at 10am on Sundays.", intent: "hours", confidence: 0.95, needs_human: false, cited_doc_ids: [docId, "not-a-doc"] });
    await receive(h, b.pnid, FROM, "wamid.2", "Do you open on Sundays?");
    expect((h.ai.inputs[1] as { knowledge: { id: string }[] }).knowledge.map((k) => k.id)).toEqual([docId]);
    const usage = (await usageRows(b.brandId)).at(-1);
    expect(usage.retrieved_doc_ids).toEqual([docId]);
    expect(usage.cited_doc_ids).toEqual([docId]);

    // A machine edit takes it back to draft until a person approves again.
    const edit = await h.app.inject({ method: "PUT", url: `${url}/${docId}`, headers: key, payload: { content: "We open at 11am on Sundays." } });
    expect(edit.json()).toMatchObject({ status: "draft", review_required: true, approved_by: null, approved_at: null });
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/kb/search?q=sundays`, headers: b.auth })).json().items).toHaveLength(0);
    // Archiving by a machine is allowed (it only removes knowledge).
    expect((await h.app.inject({ method: "PUT", url: `${url}/${docId}`, headers: key, payload: { status: "archived" } })).json().status).toBe("archived");
  });

  it("a person's document is published directly with that person as approver; reindexing keeps it published", async () => {
    const b = await whatsappBrand(h, "acme");
    const created = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/kb/documents`, headers: b.auth, payload: { title: "Returns", content: "Returns within 7 days." } });
    expect(created.json()).toMatchObject({ status: "published", approved_by: b.admin.id, review_required: false });
    const { updateDocument, getDocumentContent } = await import("../../apps/api/src/services/kb.ts");
    const re = await h.deps.db.brand(b.brandId, async (tx) => updateDocument(tx, b.brandId, created.json().id, { content: await getDocumentContent(tx, created.json().id) }, { kind: "workflow", id: "worker:kb.reindex" }));
    expect(re).toMatchObject({ status: "published", approved_by: b.admin.id });
  });
});

describe("usage reports", () => {
  it("reports estimated usage per brand by day and model, isolated between brands; superadmin sees all", async () => {
    const a = await whatsappBrand(h, "alpha");
    const c = await whatsappBrand(h, "beta");
    await receive(h, a.pnid, FROM, "wamid.a1", "What time do you open?");
    await receive(h, a.pnid, FROM, "wamid.a2", "And Saturday?");
    await receive(h, c.pnid, FROM, "wamid.b1", "What time do you open?");

    const day = (await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/ai/usage?group=day`, headers: a.auth })).json();
    expect(day.totals).toMatchObject({ calls: 2, ok: 2, input_tokens: 2000, output_tokens: 400, cost_usd: 0.016 });
    expect(day.series).toHaveLength(1);
    expect(day.estimate).toBe(true);
    const model = (await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/ai/usage?group=model`, headers: a.auth })).json();
    expect(model.series).toEqual([expect.objectContaining({ key: "claude-opus-5-5", calls: 2 })]);

    const other = (await h.app.inject({ method: "GET", url: `/v1/brands/${c.brandId}/ai/usage`, headers: c.auth })).json();
    expect(other.totals.calls).toBe(1);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/ai/usage`, headers: c.auth })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: "/v1/admin/ai/usage", headers: a.auth })).statusCode).toBe(403);

    const root = await createUser(h, "root@mikxx.test", { superadmin: true });
    const all = (await h.app.inject({ method: "GET", url: "/v1/admin/ai/usage", headers: bearer(root.token) })).json();
    expect(all.totals.calls).toBe(3);
    expect(all.brands.map((r: { brand_name: string; calls: number }) => [r.brand_name, r.calls])).toEqual([["ALPHA", 2], ["BETA", 1]]);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/ai/usage?from=2026-02-01&to=2026-01-01`, headers: a.auth })).statusCode).toBe(400);
  });
});
