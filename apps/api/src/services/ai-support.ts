import { fingerprintSecret } from "@mikxx/core";
import type { AnthropicClientCache } from "../ai/client-cache.ts";
import { classifyAiError, type ClassifiedError } from "../ai/errors.ts";
import { audit, one, type Tx } from "../db.ts";
import type { Deps, SupportReply, SupportReplyInput } from "../deps.ts";
import { AI_EFFORTS, AI_MODELS, PRICES_SOURCE } from "../ai/models.ts";
import { defaultAiSettings, getAiSettings, premiumAllowed, type AiSettings } from "./ai-settings.ts";
import { auditBudgetCrossing, breakerState, budgetStatus, firstBudgetBlockToday, recordUsage, type KeySource, type UsageOutcome } from "./ai-usage.ts";
import { findCredentialByProvider, getIntegration, type IntegrationRow } from "./credentials.ts";
import { runAnthropicProbe } from "./integrations.ts";
import { readPlatformSecret } from "./platform-secrets.ts";

/**
 * Brand-aware Claude calls. Order of checks before any call: AI enabled -> budget -> breaker
 * -> key. Anything that stops the call hands the conversation to a person; nothing partial or
 * invented is ever returned for sending. Every decision writes one ai_usage row.
 *
 * Key resolution per brand: the brand's vault credential (anthropic/default) -> the platform
 * vault secret anthropic.api_key -> env ANTHROPIC_API_KEY. Keys never leave this module
 * except into the SDK client; callers see the source and fingerprint only.
 */
export interface ResolvedKey {
  source: KeySource;
  key: string | null;
  fingerprint: string | null;
  environment: "sandbox" | "live" | null;
}

export async function resolveAnthropicKey(deps: Deps, brandId: string): Promise<ResolvedKey> {
  const brand = await deps.db.brand(brandId, async (tx) => {
    const row = await one<{ fingerprint: string; environment: "sandbox" | "live" }>(tx, "SELECT fingerprint, environment FROM credentials WHERE provider = 'anthropic' AND label = 'default'");
    return row ? { ...row, key: await findCredentialByProvider(tx, deps, brandId, "anthropic") } : null;
  });
  if (brand?.key) return { source: "brand", key: brand.key, fingerprint: brand.fingerprint, environment: brand.environment };
  const platform = await deps.db.platform(async (tx) => {
    const row = await one<{ fingerprint: string; environment: "sandbox" | "live" }>(tx, "SELECT fingerprint, environment FROM platform_secrets WHERE key = 'anthropic.api_key'");
    return row ? { ...row, key: await readPlatformSecret(tx, deps, "anthropic.api_key") } : null;
  });
  if (platform?.key) return { source: "platform", key: platform.key, fingerprint: platform.fingerprint, environment: platform.environment };
  const env = deps.config.ANTHROPIC_API_KEY;
  if (env) return { source: "env", key: env, fingerprint: fingerprintSecret(env), environment: "live" };
  return { source: "none", key: null, fingerprint: null, environment: null };
}

/** Safe view of which key calls would use: source and fingerprint only (nothing decrypted). */
export async function keyInfo(deps: Deps, brandId: string): Promise<{ source: KeySource; fingerprint: string | null }> {
  const brand = await deps.db.brand(brandId, (tx) => one<{ fingerprint: string }>(tx, "SELECT fingerprint FROM credentials WHERE provider = 'anthropic' AND label = 'default'"));
  if (brand) return { source: "brand", fingerprint: brand.fingerprint };
  const platform = await deps.db.platform((tx) => one<{ fingerprint: string }>(tx, "SELECT fingerprint FROM platform_secrets WHERE key = 'anthropic.api_key'"));
  if (platform) return { source: "platform", fingerprint: platform.fingerprint };
  const env = deps.config.ANTHROPIC_API_KEY;
  return env ? { source: "env", fingerprint: fingerprintSecret(env) } : { source: "none", fingerprint: null };
}

/** Everything the dashboard and the setup wizard show for a brand's AI. No secrets. */
export async function aiOverview(deps: Deps, brandId: string) {
  const now = deps.now();
  const key = await keyInfo(deps, brandId);
  return deps.db.brand(brandId, async (tx) => {
    const settings = await getAiSettings(tx, deps, brandId);
    const premium = await premiumAllowed(tx);
    const integration = await getIntegration(tx, "anthropic");
    const pending = await one<{ id: string; payload: Record<string, unknown>; created_at: Date }>(
      tx,
      "SELECT id, payload, created_at FROM approval_requests WHERE action = 'ai.settings_update' AND status = 'pending' AND brand_id = $1 ORDER BY created_at DESC LIMIT 1",
      [brandId],
    );
    const { month_spent_micro: _m, ...budget } = await budgetStatus(tx, settings, now);
    return {
      settings,
      defaults: defaultAiSettings(deps),
      models: AI_MODELS.map((m) => ({ id: m.id, label: m.label, premium: m.premium, allowed: premium || !m.premium, price_usd_per_mtok: m.price, ...(m.longPrompt ? { long_prompt: { above_tokens: m.longPrompt.tokens, price_usd_per_mtok: m.longPrompt.price } } : {}) })),
      efforts: AI_EFFORTS,
      premium_models_allowed: premium,
      prices_source: PRICES_SOURCE,
      key,
      budget,
      breaker: await breakerState(tx, now),
      integration: { status: integration.status, activation_state: integration.activation_state, last_test_at: integration.last_test_at, last_test_result: integration.last_test_result },
      pending_approval: pending ? { id: pending.id, changes: pending.payload.changes ?? {}, created_at: pending.created_at } : null,
    };
  });
}

export type HandoffReason = "ai_unavailable" | "ai_budget_exceeded";

export type SupportAiResult =
  | { kind: "reply"; reply: SupportReply; minConfidence: number; model: string; usageId: number }
  | { kind: "handoff"; reason: HandoffReason; outcome: UsageOutcome; details: Record<string, unknown> };

export interface CallMeta {
  purpose: string;
  conversationId?: string | null;
  messageId?: string | null;
}

/** Runs the support model for one brand under its settings, budget, breaker and key. */
export async function runBrandSupportAI(deps: Deps, brandId: string, input: SupportReplyInput, meta: CallMeta): Promise<SupportAiResult> {
  const now = deps.now();
  const retrieved = input.knowledge.map((k) => k.id);
  const gate = await deps.db.brand(brandId, async (tx) => {
    const settings = await getAiSettings(tx, deps, brandId);
    return { settings, budget: await budgetStatus(tx, settings, now), breaker: await breakerState(tx, now) };
  });
  const { settings, budget, breaker } = gate;

  const skip = async (outcome: UsageOutcome, reason: HandoffReason, details: Record<string, unknown>, key?: ResolvedKey, extra?: (tx: Tx) => Promise<void>): Promise<SupportAiResult> => {
    await deps.db.brand(brandId, async (tx) => {
      if (extra) await extra(tx);
      await recordUsage(tx, { brandId, ...meta, keySource: key?.source ?? "none", keyFingerprint: key?.fingerprint ?? null, modelRequested: settings.model, outcome, retrievedDocIds: retrieved, at: now });
    });
    return { kind: "handoff", reason, outcome, details };
  };

  if (!deps.ai.available) return skip("no_key", "ai_unavailable", { note: "No AI credential configured" });
  if (!settings.enabled) return skip("disabled", "ai_unavailable", { note: "AI is disabled for this brand" });
  if (budget.blocked_by === "zero") return skip("disabled", "ai_unavailable", { note: "AI budget is 0" });
  if (budget.blocked_by) {
    return skip("budget_blocked", "ai_budget_exceeded", { period: budget.blocked_by, estimate: true }, undefined, async (tx) => {
      if (await firstBudgetBlockToday(tx, now)) {
        await audit(tx, { brandId, actorKind: "system", action: "ai.budget_blocked", targetType: "ai_settings", targetId: brandId, metadata: { period: budget.blocked_by, month_spent_usd: budget.month_spent_usd, month_cap_usd: budget.month_cap_usd, day_spent_usd: budget.day_spent_usd, day_cap_usd: budget.day_cap_usd, estimate: true } });
      }
    });
  }
  if (breaker.state === "open") return skip("breaker_open", "ai_unavailable", { breaker: "open", open_until: breaker.open_until, last_error: breaker.last_error_code });

  const key = await resolveAnthropicKey(deps, brandId);
  if (deps.ai.needsKey && !key.key) return skip("no_key", "ai_unavailable", { note: "No AI credential configured" }, key);

  const started = Date.now();
  let reply: SupportReply;
  try {
    reply = await deps.ai.generateSupportReply(input, { apiKey: key.key ?? undefined, brandId, model: settings.model, effort: settings.effort });
  } catch (e) {
    const err = classifyAiError(e, [key.key]);
    await deps.db.brand(brandId, async (tx) => {
      await recordUsage(tx, { brandId, ...meta, keySource: key.source, keyFingerprint: key.fingerprint, modelRequested: settings.model, latencyMs: Date.now() - started, outcome: "error", errorCode: err.code, retrievedDocIds: retrieved, at: now });
      if (err.code === "auth") await markAnthropicFailing(tx, brandId, err, key, now);
    });
    if (err.code === "auth" && key.key) clientCache(deps)?.invalidate(key.key);
    return { kind: "handoff", reason: "ai_unavailable", outcome: "error", details: { error: err.code, message: err.message, http_status: err.status } };
  }

  const outcome: UsageOutcome = reply.stop === "refusal" ? "refusal" : reply.stop === "max_tokens" ? "max_tokens" : "ok";
  const known = new Set(retrieved);
  const cited = reply.cited_doc_ids.filter((id) => known.has(id));
  const usageId = await deps.db.brand(brandId, async (tx) => {
    const r = await recordUsage(tx, {
      brandId, ...meta, keySource: key.source, keyFingerprint: key.fingerprint, modelRequested: settings.model, usage: reply.usage ?? null,
      latencyMs: Date.now() - started, outcome, errorCode: reply.stop === "no_output" ? "no_output" : null, retrievedDocIds: retrieved, citedDocIds: cited, at: now,
    });
    await auditBudgetCrossing(tx, brandId, settings, budget.month_spent_micro, r.cost_micro_usd);
    return r.id;
  });
  return { kind: "reply", reply: { ...reply, cited_doc_ids: cited }, minConfidence: settings.min_confidence, model: reply.usage?.model_served ?? settings.model, usageId };
}

function clientCache(deps: Deps): AnthropicClientCache | undefined {
  return (deps.ai as { clients?: AnthropicClientCache }).clients;
}

/** A 401 means the resolved key is bad: the brand's Anthropic integration is failing. */
async function markAnthropicFailing(tx: Tx, brandId: string, err: ClassifiedError, key: ResolvedKey, at: Date): Promise<void> {
  const result = { ok: false, at: at.toISOString(), error: err.code, message: err.message, http_status: err.status, credential_source: key.source, key_fingerprint: key.fingerprint, observed_in: "support_call" };
  await tx.query(
    `INSERT INTO integrations (brand_id, provider, status, last_test_at, last_test_result) VALUES ($1,'anthropic','failing',$2,$3)
     ON CONFLICT (brand_id, provider) DO UPDATE SET status = 'failing', last_test_at = EXCLUDED.last_test_at,
       last_test_result = EXCLUDED.last_test_result, updated_at = now()`,
    [brandId, at, result],
  );
  await audit(tx, { brandId, actorKind: "system", action: "ai.auth_failed", targetType: "integration", targetId: "anthropic", metadata: { key_source: key.source, key_fingerprint: key.fingerprint, http_status: err.status } });
}

/**
 * Connection test for a brand: resolves the key as calls do and runs the shared Anthropic
 * probe (models.retrieve on the brand's model). Records the result on the integration row.
 */
export async function testBrandAi(deps: Deps, brandId: string, actor: { kind: "user" | "api_key" | "mcp" | "workflow"; id: string }) {
  const settings = await deps.db.brand(brandId, (tx) => getAiSettings(tx, deps, brandId));
  const key = await resolveAnthropicKey(deps, brandId);
  const started = Date.now();
  let ok = false;
  let detail: Record<string, unknown>;
  if (!key.key) detail = { error: "no_credential", message: "No Anthropic key for this brand, the platform or the environment" };
  else {
    try {
      const m = await runAnthropicProbe(key.key, settings.model);
      ok = true;
      detail = { call: "anthropic.models.retrieve", model: m.id };
    } catch (e) {
      const err = classifyAiError(e, [key.key]);
      detail = { error: err.code, message: err.message, http_status: err.status };
    }
  }
  const at = deps.now();
  const result: Record<string, unknown> = { ok, at: at.toISOString(), duration_ms: Date.now() - started, credential_source: key.source, key_fingerprint: key.fingerprint, environment: key.environment, model: settings.model, ...detail };
  return deps.db.brand(brandId, async (tx) => {
    const current = await getIntegration(tx, "anthropic");
    let status: IntegrationRow["status"];
    if (!ok) status = key.key ? "failing" : "not_configured";
    else status = current.activation_state === "live" && key.environment === "live" ? "live_verified" : "sandbox_verified";
    await tx.query(
      `INSERT INTO integrations (brand_id, provider, status, last_test_at, last_test_result) VALUES ($1,'anthropic',$2,$3,$4)
       ON CONFLICT (brand_id, provider) DO UPDATE SET status = EXCLUDED.status, last_test_at = EXCLUDED.last_test_at,
         last_test_result = EXCLUDED.last_test_result, updated_at = now()`,
      [brandId, status, at, result],
    );
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: ok ? "ai.test_passed" : "ai.test_failed", targetType: "integration", targetId: "anthropic", metadata: { status, key_source: key.source, model: settings.model, ...(ok ? {} : { error: detail.error ?? null }) } });
    return { ok, status, result };
  });
}

export type { AiSettings };
