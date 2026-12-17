import { z } from "zod";
import { audit } from "../../db.ts";
import { parse } from "../../http.ts";
import { badRequest } from "../../errors.ts";
import { deletePlatformSecret, listPlatformSecrets, recordPlatformSecretTest, storePlatformSecret } from "../platform-secrets.ts";
import { maskId, registerSetupItem, type SetupDirectContext, type SetupItem } from "../setup.ts";
import { commonStatus, deleteSetting, errorInfo, patchRecord, permissionDiff, readRecord, readSetting, result, testedState, writeSetting } from "./common.ts";
import { invalidateWebhookSecrets, metaApp, systemUserToken } from "./meta-secrets.ts";

/** Everything the platform's features can use. The system-user token should hold all of these. */
export const REQUIRED_META_PERMISSIONS = [
  "whatsapp_business_messaging",
  "whatsapp_business_management",
  "business_management",
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_metadata",
  "pages_manage_posts",
  "instagram_basic",
  "instagram_manage_insights",
  "instagram_content_publish",
  "instagram_manage_comments",
  "read_insights",
  "ads_read",
  "ads_management",
  "leads_retrieval",
];

const ENV_OPTIONS = [
  { value: "sandbox", label: "Sandbox" },
  { value: "live", label: "Live" },
];

async function fingerprint(tx: import("../../db.ts").Tx, key: string): Promise<string | null> {
  return (await listPlatformSecrets(tx)).find((s) => s.key === key)?.fingerprint ?? null;
}

// --- Meta Developer App ---------------------------------------------------------------------
const AppInput = z
  .object({
    app_id: z.string().trim().regex(/^\d{5,25}$/, "App ID is numeric").optional().or(z.literal("").transform(() => undefined)),
    app_secret: z.string().trim().min(16).max(256).optional().or(z.literal("").transform(() => undefined)),
  })
  .strict();

const metaAppItem: SetupItem = {
  id: "meta-app",
  scope: "platform",
  group: "meta",
  title: "Meta Developer App",
  order: 20,
  async actions(ctx) {
    const s = await readSetting<{ id?: string }>(ctx.tx, "meta.app");
    return [
      { id: "configure", label: "Configure", fields: [
        { name: "app_id", label: "App ID", type: "text", required: true, value: s?.id ?? null },
        { name: "app_secret", label: "App secret", type: "secret" },
      ] },
      { id: "test", label: "Test connection" },
      { id: "disconnect", label: "Disconnect", danger: true },
    ];
  },
  async status(ctx) {
    const m = await metaApp(ctx.tx, ctx.deps);
    const rec = await readRecord(ctx.tx, "meta-app");
    const fp = await fingerprint(ctx.tx, "meta.app_secret");
    const configured = Boolean(m.appId && m.appSecret);
    const state = !m.appId && !m.appSecret ? "not_started" : !configured ? "in_progress" : testedState(rec, true);
    return {
      state,
      summary: configured
        ? `App ${maskId(m.appId)} · secret from ${m.secretSource}${m.secretSource === "env" ? " (fallback)" : ""}. Webhook signatures use this secret.`
        : m.appId ? "App secret missing" : "Add the app ID and secret",
      masked: {
        ...(m.appId ? { app_id: maskId(m.appId), app_id_source: m.appIdSource ?? "" } : {}),
        ...(m.secretSource ? { secret_source: m.secretSource } : {}),
        ...(fp ? { secret: fp } : {}),
      },
      ...commonStatus(rec),
    };
  },
  async run(ctx, action, input) {
    const user = ctx.principal.id;
    if (action === "configure") {
      const body = parse(AppInput, input);
      if (!body.app_id && !body.app_secret) throw badRequest("Give an app ID, an app secret or both");
      if (body.app_id) await writeSetting(ctx.tx, "meta.app", { id: body.app_id }, user);
      const out = body.app_secret ? await storePlatformSecret(ctx.tx, ctx.deps, "meta.app_secret", body.app_secret, { environment: "live", actorId: user }) : null;
      await patchRecord(ctx.tx, "meta-app", { last_test: null, last_error: null }, user);
      await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user, action: "setup.meta_app.configured", targetType: "setup_item", targetId: "meta-app", metadata: { app_id: body.app_id ? maskId(body.app_id) : null, secret_changed: Boolean(out) } });
      invalidateWebhookSecrets(ctx.deps);
      return result(true, "connected", "Saved. Run a test.", out ? { secret_fingerprint: out.fingerprint } : undefined);
    }
    if (action === "disconnect") {
      const removed = await deletePlatformSecret(ctx.tx, "meta.app_secret", user);
      const removedId = await deleteSetting(ctx.tx, "meta.app");
      await patchRecord(ctx.tx, "meta-app", { last_test: null, last_error: null }, user);
      invalidateWebhookSecrets(ctx.deps);
      const fallback = Boolean(ctx.deps.config.META_APP_SECRET);
      return result(true, fallback ? "in_progress" : "not_started", removed || removedId ? `Removed from the vault${fallback ? "; env fallback still in effect" : ""}` : "Nothing stored");
    }
    throw badRequest(`Unsupported action ${action}`);
  },
  async runDirect(ctx, action) {
    if (action !== "test") return undefined;
    const m = await ctx.deps.db.platform((tx) => metaApp(tx, ctx.deps));
    if (!m.appId || !m.appSecret) return result(false, "in_progress", "App ID and secret are both needed");
    const at = ctx.deps.now();
    let rec: Parameters<typeof patchRecord>[2];
    try {
      const app = await ctx.deps.meta.verifyApp(m.appId, m.appSecret);
      rec = { last_test: { ok: true, at: at.toISOString(), detail: { app_id: maskId(app.id), name: app.name, secret_source: m.secretSource } }, last_error: null };
    } catch (e) {
      const err = errorInfo(e, [m.appSecret], at);
      rec = { last_test: { ok: false, at: at.toISOString() }, last_error: err };
    }
    await ctx.deps.db.platform(async (tx) => {
      await patchRecord(tx, "meta-app", rec, ctx.principal.id);
      if (m.secretSource === "vault") await recordPlatformSecretTest(tx, "meta.app_secret", { ok: Boolean(rec.last_test?.ok), detail: rec.last_test?.detail ?? { error: rec.last_error?.code } });
    });
    return rec.last_test?.ok ? result(true, "verified", `App verified: ${String(rec.last_test.detail?.name ?? "")}`) : result(false, "error", rec.last_error!.message, { error: rec.last_error });
  },
};

// --- System-user token ----------------------------------------------------------------------
const TokenInput = z.object({ token: z.string().trim().min(20).max(4096), environment: z.enum(["sandbox", "live"]).default("sandbox") }).strict();

async function systemUserMaterial(ctx: SetupDirectContext) {
  return ctx.deps.db.platform(async (tx) => {
    const app = await metaApp(tx, ctx.deps);
    return { token: await systemUserToken(tx, ctx.deps), appId: app.appId, appSecret: app.appSecret };
  });
}

const systemUserItem: SetupItem = {
  id: "meta-system-user",
  scope: "platform",
  group: "meta",
  title: "Meta system user token",
  order: 30,
  actions: () => [
    { id: "connect", label: "Connect", fields: [
      { name: "token", label: "System-user access token", type: "secret", required: true },
      { name: "environment", label: "Environment", type: "select", options: ENV_OPTIONS, value: "sandbox" },
    ] },
    { id: "test", label: "Test connection" },
    { id: "permissions", label: "Check permissions" },
    { id: "disconnect", label: "Disconnect", danger: true },
  ],
  async status(ctx) {
    const rec = await readRecord(ctx.tx, "meta-system-user");
    const fp = await fingerprint(ctx.tx, "meta.system_user_token");
    let state = testedState(rec, Boolean(fp));
    if (state === "verified" && rec.permissions?.missing.length) state = "connected";
    const missing = rec.permissions?.missing.length ?? null;
    return {
      state,
      summary: !fp ? "Add a system-user token" : missing === null ? "Token stored. Check permissions." : missing ? `${missing} permission(s) missing` : "All permissions granted",
      masked: {
        ...(fp ? { token: fp } : {}),
        ...(rec.permissions?.expires_at !== undefined ? { expires: rec.permissions.expires_at ?? "never" } : {}),
        ...(rec.permissions?.type ? { type: rec.permissions.type } : {}),
      },
      ...commonStatus(rec),
    };
  },
  async run(ctx, action, input) {
    const user = ctx.principal.id;
    if (action === "connect") {
      const body = parse(TokenInput, input);
      const out = await storePlatformSecret(ctx.tx, ctx.deps, "meta.system_user_token", body.token, { environment: body.environment, actorId: user });
      await patchRecord(ctx.tx, "meta-system-user", { last_test: null, last_error: null, permissions: null }, user);
      return result(true, "connected", "Stored. Test it and check permissions.", { fingerprint: out.fingerprint });
    }
    if (action === "disconnect") {
      const removed = await deletePlatformSecret(ctx.tx, "meta.system_user_token", user);
      await patchRecord(ctx.tx, "meta-system-user", { last_test: null, last_error: null, permissions: null }, user);
      return result(true, "not_started", removed ? "Token removed" : "Nothing stored");
    }
    throw badRequest(`Unsupported action ${action}`);
  },
  async runDirect(ctx, action) {
    if (action !== "test" && action !== "permissions") return undefined;
    const m = await systemUserMaterial(ctx);
    if (!m.token) return result(false, "not_started", "No system-user token stored");
    const creds = { accessToken: m.token };
    const at = ctx.deps.now();
    const secrets = [m.token, m.appSecret];
    let rec: Parameters<typeof patchRecord>[2];
    let message: string;
    try {
      if (action === "test") {
        const me = await ctx.deps.meta.whoAmI(creds);
        rec = { last_test: { ok: true, at: at.toISOString(), detail: { id: maskId(me.id), name: me.name ?? null } }, last_error: null };
        message = `Token works (${me.name ?? maskId(me.id)})`;
      } else {
        const appToken = m.appId && m.appSecret ? `${m.appId}|${m.appSecret}` : undefined;
        const info = await ctx.deps.meta.inspectToken(creds, appToken);
        const diff = permissionDiff(REQUIRED_META_PERMISSIONS, info.granted);
        rec = { permissions: { ...diff, expires_at: info.expiresAt, type: info.type, at: at.toISOString() } };
        if (!info.valid) rec.last_error = { code: "meta.token_invalid", message: "Meta reports the token as invalid", at: at.toISOString() };
        message = !info.valid ? "Token is invalid" : diff.missing.length ? `Missing: ${diff.missing.join(", ")}` : "All permissions granted";
      }
    } catch (e) {
      rec = { last_error: errorInfo(e, secrets, at), ...(action === "test" ? { last_test: { ok: false, at: at.toISOString() } } : {}) };
      message = rec.last_error!.message;
    }
    await ctx.deps.db.platform(async (tx) => {
      await patchRecord(tx, "meta-system-user", rec, ctx.principal.id);
      if (action === "test") await recordPlatformSecretTest(tx, "meta.system_user_token", { ok: Boolean(rec.last_test?.ok), detail: rec.last_test?.detail ?? { error: rec.last_error?.code } });
    });
    if (rec.last_error) return result(false, "error", message, { error: rec.last_error });
    return result(true, action === "test" ? "verified" : rec.permissions?.missing.length ? "connected" : "verified", message, rec.permissions ? { permissions: rec.permissions } : undefined);
  },
};

// --- Meta Business Account ------------------------------------------------------------------
const BusinessInput = z.object({ business_id: z.string().trim().regex(/^\d{5,25}$/, "Business ID is numeric"), name: z.string().trim().max(200).optional() }).strict();

const businessItem: SetupItem = {
  id: "meta-business",
  scope: "platform",
  group: "meta",
  title: "Meta Business Account",
  order: 10,
  async actions(ctx) {
    const b = await readSetting<{ id?: string; name?: string }>(ctx.tx, "meta.business");
    return [
      { id: "configure", label: "Configure", fields: [
        { name: "business_id", label: "Business ID", type: "text", required: true, value: b?.id ?? null },
        { name: "name", label: "Name", type: "text", value: b?.name ?? null },
      ] },
      { id: "test", label: "Test connection" },
      { id: "refresh", label: "Refresh" },
      { id: "disconnect", label: "Disconnect", danger: true },
    ];
  },
  async status(ctx) {
    const b = await readSetting<{ id?: string; name?: string | null }>(ctx.tx, "meta.business");
    const rec = await readRecord(ctx.tx, "meta-business");
    const hasToken = Boolean(await fingerprint(ctx.tx, "meta.system_user_token"));
    let state = testedState(rec, Boolean(b?.id));
    const health = (rec.last_sync as { health?: string } | null | undefined)?.health;
    if (state === "verified" && health && health !== "ok") state = "error";
    return {
      state,
      summary: !b?.id ? "Add the business ID" : `${b.name ?? "Business"} ${maskId(b.id)}${hasToken ? "" : " · add a system-user token to verify"}${health ? ` · ${health}` : ""}`,
      masked: b?.id ? { business_id: maskId(b.id), ...(b.name ? { name: b.name } : {}) } : {},
      ...commonStatus(rec),
    };
  },
  async run(ctx, action, input) {
    const user = ctx.principal.id;
    if (action === "configure") {
      const body = parse(BusinessInput, input);
      await writeSetting(ctx.tx, "meta.business", { id: body.business_id, name: body.name ?? null }, user);
      await patchRecord(ctx.tx, "meta-business", { last_test: null, last_error: null, last_sync: null }, user);
      await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user, action: "setup.meta_business.configured", targetType: "setup_item", targetId: "meta-business", metadata: { business_id: maskId(body.business_id) } });
      return result(true, "connected", "Saved. Run a test.");
    }
    if (action === "disconnect") {
      const removed = await deleteSetting(ctx.tx, "meta.business");
      await patchRecord(ctx.tx, "meta-business", { last_test: null, last_error: null, last_sync: null }, user);
      return result(true, "not_started", removed ? "Removed" : "Nothing stored");
    }
    throw badRequest(`Unsupported action ${action}`);
  },
  async runDirect(ctx, action) {
    if (action !== "test" && action !== "refresh") return undefined;
    const m = await ctx.deps.db.platform(async (tx) => ({
      business: await readSetting<{ id?: string; name?: string | null }>(tx, "meta.business"),
      token: await systemUserToken(tx, ctx.deps),
    }));
    if (!m.business?.id) return result(false, "not_started", "Add the business ID first");
    if (!m.token) return result(false, "blocked", "Add the Meta system-user token first");
    const at = ctx.deps.now().toISOString();
    let rec: Parameters<typeof patchRecord>[2];
    let name: string | null = null;
    try {
      const info = await ctx.deps.meta.getAssetInfo({ accessToken: m.token }, "business", m.business.id);
      name = info.name;
      rec = { last_test: { ok: true, at, detail: { health: info.health } }, last_error: null };
      if (action === "refresh") rec.last_sync = { at, health: info.health, fields: info.fields };
    } catch (e) {
      rec = { last_test: { ok: false, at }, last_error: errorInfo(e, [m.token], ctx.deps.now()) };
    }
    await ctx.deps.db.platform(async (tx) => {
      await patchRecord(tx, "meta-business", rec, ctx.principal.id);
      if (name && action === "refresh") await writeSetting(tx, "meta.business", { id: m.business!.id, name }, ctx.principal.id);
    });
    if (rec.last_error) return result(false, "error", rec.last_error.message, { error: rec.last_error });
    return result(true, "verified", name ? `Reached ${name}` : "Reached the business account");
  },
};

registerSetupItem(businessItem);
registerSetupItem(metaAppItem);
registerSetupItem(systemUserItem);
