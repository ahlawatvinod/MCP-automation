import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman, requireSuperadmin } from "../auth.ts";
import { AI_EFFORTS, AI_MODELS } from "../ai/models.ts";
import { audit, one } from "../db.ts";
import { badRequest, notFound } from "../errors.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { onAiSettingsApproved, PREMIUM_SETTING, premiumAllowed, updateAiSettings, type AiSettingsPatch } from "../services/ai-settings.ts";
import { aiOverview, testBrandAi } from "../services/ai-support.ts";
import { usageByBrand, usageReport } from "../services/ai-usage.ts";
import { registerExecutor } from "../services/approvals.ts";
import { registerSetupItem, type SetupItemStatus, type SetupState } from "../services/setup.ts";

/**
 * Phase 18: per-brand AI settings, connection test, usage and budgets. Settings changes that
 * raise spend become `ai.settings_update` approvals; costs are estimates (see ai/models.ts).
 */
const Settings = z
  .object({
    enabled: z.boolean(),
    model: z.string().regex(/^claude-[a-z0-9-]{3,60}$/),
    effort: z.enum(["low", "medium", "high"]),
    min_confidence: z.number().min(0).max(1),
    monthly_budget_usd: z.number().min(0).max(100000),
    daily_budget_usd: z.number().min(0).max(100000).nullable(),
    justification: z.string().max(2000).optional(),
  })
  .partial()
  .strict();
const UsageQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  group: z.enum(["day", "model"]).default("day"),
});
const PlatformAi = z.object({ allow_premium_models: z.boolean() }).strict();

function range(q: z.infer<typeof UsageQuery>, now: Date) {
  const to = q.to ?? new Date(now.getTime() + 1);
  const from = q.from ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  if (from >= to) throw badRequest("from must be before to");
  if (to.getTime() - from.getTime() > 400 * 86400_000) throw badRequest("Range is limited to 400 days");
  return { from, to };
}

registerExecutor("ai.settings_update", (p, { tx, deps, approval }) => onAiSettingsApproved(tx, deps, approval, p));

// Setup wizard ---------------------------------------------------------------------------------
const toNumber = (v: unknown) => (v === "" || v === null || v === undefined ? undefined : Number(v));
const toBool = (v: unknown) => (v === undefined ? undefined : v === true || v === "true");

registerSetupItem({
  id: "ai",
  scope: "brand",
  group: "ai",
  title: "AI replies",
  order: 60,
  permission: "brand.manage",
  async actions(ctx) {
    const o = await aiOverview(ctx.deps, ctx.brandId!);
    return [
      {
        id: "configure",
        label: "Configure",
        needs_approval: false,
        fields: [
          { name: "enabled", label: "AI replies on", type: "boolean", value: o.settings.enabled },
          { name: "model", label: "Model", type: "select", value: o.settings.model, options: o.models.filter((m) => m.allowed).map((m) => ({ value: m.id, label: `${m.label} · $${m.price_usd_per_mtok.input}/$${m.price_usd_per_mtok.output}` })) },
          { name: "effort", label: "Effort", type: "select", value: o.settings.effort, options: AI_EFFORTS.map((e) => ({ value: e, label: e })) },
          { name: "monthly_budget_usd", label: "Monthly budget (USD)", type: "number", value: o.settings.monthly_budget_usd },
          { name: "daily_budget_usd", label: "Daily budget (USD)", type: "number", value: o.settings.daily_budget_usd },
        ],
      },
      { id: "test", label: "Test connection" },
    ];
  },
  async status(ctx) {
    const o = await aiOverview(ctx.deps, ctx.brandId!);
    const last = o.integration.last_test_result as { ok?: boolean; error?: string; message?: string; at?: string } | null;
    let state: SetupState = "connected";
    if (o.key.source === "none") state = "not_started";
    else if (o.pending_approval) state = "pending_approval";
    else if (o.integration.status === "failing" || o.breaker.state !== "closed") state = "error";
    else if (o.integration.status === "sandbox_verified" || o.integration.status === "live_verified") state = "verified";
    const status: SetupItemStatus = {
      state,
      summary: o.key.source === "none"
        ? "Add an Anthropic key (platform or brand)"
        : `${o.settings.enabled ? o.settings.model : "AI off"} · $${o.budget.month_spent_usd.toFixed(2)} of $${o.budget.month_cap_usd} (est.)`,
      masked: { key_source: o.key.source, ...(o.key.fingerprint ? { key: o.key.fingerprint } : {}), model: o.settings.model, effort: o.settings.effort, budget: o.budget.state, breaker: o.breaker.state },
      last_test_at: o.integration.last_test_at ? new Date(o.integration.last_test_at).toISOString() : null,
      error: last && last.ok === false ? { code: String(last.error ?? "error"), message: String(last.message ?? ""), at: last.at ?? null } : o.breaker.state !== "closed" ? { code: "breaker_open", message: `Last error: ${o.breaker.last_error_code ?? "unknown"}`, at: o.breaker.open_until } : null,
    };
    return status;
  },
  async run(ctx, action, input) {
    if (action !== "configure") throw badRequest(`Unsupported action ${action}`);
    const patch: AiSettingsPatch = {};
    const enabled = toBool(input.enabled);
    if (enabled !== undefined) patch.enabled = enabled;
    if (typeof input.model === "string" && input.model) patch.model = input.model;
    if (typeof input.effort === "string" && input.effort) patch.effort = input.effort as AiSettingsPatch["effort"];
    const monthly = toNumber(input.monthly_budget_usd);
    if (monthly !== undefined) patch.monthly_budget_usd = monthly;
    if ("daily_budget_usd" in input) patch.daily_budget_usd = toNumber(input.daily_budget_usd) ?? null;
    const body = parse(Settings, patch);
    const r = await updateAiSettings(ctx.tx, ctx.deps, ctx.brandId!, body, ctx.principal);
    if (r.approval_id) return { ok: true, state: "pending_approval", message: `Saved ${r.applied.join(", ") || "nothing"} now; ${r.pending.join(", ")} awaits approval`, approval_id: r.approval_id };
    return { ok: true, state: "connected", message: r.applied.length ? "Saved" : "No changes" };
  },
  async runDirect(ctx, action) {
    if (action !== "test") return undefined;
    const r = await testBrandAi(ctx.deps, ctx.brandId!, { kind: "user", id: ctx.principal.id });
    return { ok: r.ok, state: r.ok ? "verified" : "error", message: r.ok ? `Model ${String(r.result.model)} reachable` : String(r.result.message ?? r.result.error), detail: { result: r.result } };
  },
});

registerSetupItem({
  id: "ai-defaults",
  scope: "platform",
  group: "ai",
  title: "AI defaults",
  order: 51,
  async actions(ctx) {
    const premium = await premiumAllowed(ctx.tx);
    return [{ id: "configure", label: "Configure", fields: [{ name: "allow_premium_models", label: "Offer premium models (Fable 5.2)", type: "boolean", value: premium }] }];
  },
  async status(ctx) {
    const c = ctx.deps.config;
    const premium = await premiumAllowed(ctx.tx);
    return {
      state: "connected",
      summary: `${c.CLAUDE_MODEL} · ${c.CLAUDE_EFFORT} · $${c.AI_DEFAULT_MONTHLY_BUDGET_USD}/brand/month`,
      masked: { model: c.CLAUDE_MODEL, effort: c.CLAUDE_EFFORT, min_confidence: String(c.AI_MIN_CONFIDENCE), monthly_budget_usd: String(c.AI_DEFAULT_MONTHLY_BUDGET_USD), premium_models: premium ? "on" : "off" },
    };
  },
  async run(ctx, action, input) {
    if (action !== "configure") throw badRequest(`Unsupported action ${action}`);
    const body = parse(PlatformAi, { allow_premium_models: toBool(input.allow_premium_models) ?? false });
    await setPremium(ctx.tx, body.allow_premium_models, ctx.principal.id);
    return { ok: true, state: "connected", message: body.allow_premium_models ? "Premium models offered" : "Premium models hidden" };
  },
});

async function setPremium(tx: Parameters<typeof premiumAllowed>[0], on: boolean, actorId: string): Promise<void> {
  const before = await premiumAllowed(tx);
  await tx.query(
    `INSERT INTO platform_settings (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [PREMIUM_SETTING, JSON.stringify(on), actorId],
  );
  await audit(tx, { brandId: null, actorKind: "user", actorId, action: "ai.platform_settings_updated", targetType: "platform_setting", targetId: PREMIUM_SETTING, metadata: { from: before, to: on } });
}

export default async function aiRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/ai", { schema: doc("ai", "AI settings, key source (fingerprint only), budget, breaker and last test", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "brand.read");
      if (!(await db.brand(brandId, (tx) => one(tx, "SELECT 1 FROM brands WHERE id = $1", [brandId])))) throw notFound("Brand");
      return aiOverview(deps, brandId);
    });

    s.put("/v1/brands/:brandId/ai", { schema: doc("ai", "Update AI settings: lowering applies now, raising spend files an approval", { params: BrandParams, body: Settings }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const { justification, ...patch } = parse(Settings, req.body);
      authorize(req, brandId, "brand.manage");
      const p = requireHuman(req);
      const r = await db.brand(brandId, (tx) => updateAiSettings(tx, deps, brandId, patch, p, justification));
      return reply.status(r.approval_id ? 202 : 200).send({ ...r, approval_required: Boolean(r.approval_id) });
    });

    s.post("/v1/brands/:brandId/ai/test", { schema: doc("ai", "Test the brand's Anthropic key on its model (models.retrieve)", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const p = authorize(req, brandId, "integrations.manage");
      return testBrandAi(deps, brandId, actorOf(p));
    });

    s.get("/v1/brands/:brandId/ai/usage", { schema: doc("ai", "Estimated AI usage and cost: totals and a series by day or model", { params: BrandParams, query: UsageQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(UsageQuery, req.query);
      authorize(req, brandId, "analytics.read");
      const { from, to } = range(q, deps.now());
      return db.brand(brandId, (tx) => usageReport(tx, { from, to, group: q.group }));
    });

    s.get("/v1/admin/ai/usage", { schema: doc("ai", "Estimated AI usage for all brands (superadmin)", { query: UsageQuery }) }, async (req) => {
      requireSuperadmin(req);
      const q = parse(UsageQuery, req.query);
      const { from, to } = range(q, deps.now());
      return db.platform(async (tx) => ({ ...(await usageReport(tx, { from, to, group: q.group })), brands: await usageByBrand(tx, from, to) }));
    });

    s.get("/v1/admin/ai/settings", { schema: doc("ai", "Platform AI defaults and premium-model switch (superadmin)") }, async (req) => {
      requireSuperadmin(req);
      const c = deps.config;
      const premium = await db.platform((tx) => premiumAllowed(tx));
      return { allow_premium_models: premium, defaults: { model: c.CLAUDE_MODEL, effort: c.CLAUDE_EFFORT, min_confidence: c.AI_MIN_CONFIDENCE, monthly_budget_usd: c.AI_DEFAULT_MONTHLY_BUDGET_USD, timeout_ms: c.AI_TIMEOUT_MS }, models: AI_MODELS };
    });

    s.put("/v1/admin/ai/settings", { schema: doc("ai", "Offer or hide premium models (superadmin)", { body: PlatformAi }) }, async (req) => {
      const p = requireSuperadmin(req);
      const body = parse(PlatformAi, req.body);
      await db.platform((tx) => setPremium(tx, body.allow_premium_models, p.id));
      return { allow_premium_models: body.allow_premium_models };
    });
  });
}
