import { z } from "zod";
import { badRequest } from "../../errors.ts";
import { parse } from "../../http.ts";
import { runAnthropicProbe } from "../integrations.ts";
import { deletePlatformSecret, listPlatformSecrets, readPlatformSecret, recordPlatformSecretTest, storePlatformSecret } from "../platform-secrets.ts";
import { registerSetupItem, type SetupItem } from "../setup.ts";
import { commonStatus, errorInfo, patchRecord, readRecord, result, testedState } from "./common.ts";

/** Platform Anthropic API key. Model selection, usage and budgets are separate items. */
const KeyInput = z.object({ api_key: z.string().trim().min(20).max(512), environment: z.enum(["sandbox", "live"]).default("live") }).strict();

const anthropicItem: SetupItem = {
  id: "anthropic",
  scope: "platform",
  group: "ai",
  title: "Anthropic API",
  order: 50,
  actions: () => [
    { id: "connect", label: "Connect", fields: [{ name: "api_key", label: "API key", type: "secret", required: true }] },
    { id: "test", label: "Test connection" },
    { id: "disconnect", label: "Disconnect", danger: true },
  ],
  async status(ctx) {
    const fp = (await listPlatformSecrets(ctx.tx)).find((s) => s.key === "anthropic.api_key")?.fingerprint ?? null;
    const env = Boolean(ctx.deps.config.ANTHROPIC_API_KEY);
    const rec = await readRecord(ctx.tx, "anthropic");
    const source = fp ? "vault" : env ? "env" : null;
    return {
      state: testedState(rec, Boolean(source)),
      summary: source ? `Key from ${source}${source === "env" ? " (fallback)" : ""} · model ${ctx.deps.config.CLAUDE_MODEL}` : "Add an API key",
      masked: { ...(fp ? { api_key: fp } : {}), source: source ?? "none", model: ctx.deps.config.CLAUDE_MODEL },
      ...commonStatus(rec),
    };
  },
  async run(ctx, action, input) {
    const user = ctx.principal.id;
    if (action === "connect") {
      const body = parse(KeyInput, input);
      const out = await storePlatformSecret(ctx.tx, ctx.deps, "anthropic.api_key", body.api_key, { environment: body.environment, actorId: user });
      await patchRecord(ctx.tx, "anthropic", { last_test: null, last_error: null }, user);
      return result(true, "connected", "Stored. Run a test.", { fingerprint: out.fingerprint });
    }
    if (action === "disconnect") {
      const removed = await deletePlatformSecret(ctx.tx, "anthropic.api_key", user);
      await patchRecord(ctx.tx, "anthropic", { last_test: null, last_error: null }, user);
      const env = Boolean(ctx.deps.config.ANTHROPIC_API_KEY);
      return result(true, env ? "connected" : "not_started", removed ? `Key removed${env ? "; env fallback in effect" : ""}` : "Nothing stored");
    }
    throw badRequest(`Unsupported action ${action}`);
  },
  async runDirect(ctx, action) {
    if (action !== "test") return undefined;
    const m = await ctx.deps.db.platform(async (tx) => {
      const v = await readPlatformSecret(tx, ctx.deps, "anthropic.api_key").catch(() => null);
      return v ? { key: v, source: "vault" } : { key: ctx.deps.config.ANTHROPIC_API_KEY ?? null, source: "env" };
    });
    if (!m.key) return result(false, "not_started", "No Anthropic API key configured");
    const at = ctx.deps.now();
    const model = ctx.deps.config.CLAUDE_MODEL;
    let rec: Parameters<typeof patchRecord>[2];
    try {
      const r = await runAnthropicProbe(m.key, model);
      rec = { last_test: { ok: true, at: at.toISOString(), detail: { call: "models.retrieve", model: r.id, source: m.source } }, last_error: null };
    } catch (e) {
      rec = { last_test: { ok: false, at: at.toISOString() }, last_error: errorInfo(e, [m.key], at) };
    }
    await ctx.deps.db.platform(async (tx) => {
      await patchRecord(tx, "anthropic", rec, ctx.principal.id);
      if (m.source === "vault") await recordPlatformSecretTest(tx, "anthropic.api_key", { ok: Boolean(rec.last_test?.ok), detail: rec.last_test?.detail ?? { error: rec.last_error?.code } });
    });
    return rec.last_error ? result(false, "error", rec.last_error.message, { error: rec.last_error }) : result(true, "verified", `Model ${model} reachable`);
  },
};

registerSetupItem(anthropicItem);
