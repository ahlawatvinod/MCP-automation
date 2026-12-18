import { z } from "zod";
import { audit } from "../../db.ts";
import { parse } from "../../http.ts";
import { badRequest } from "../../errors.ts";
import { checkOAuthApp, oauthApp, redirectUri, type OAuthFamily } from "../connector-oauth.ts";
import { deletePlatformSecret, listPlatformSecrets, recordPlatformSecretTest, storePlatformSecret } from "../platform-secrets.ts";
import { maskId, registerSetupItem, type SetupItem } from "../setup.ts";
import { commonStatus, deleteSetting, patchRecord, readRecord, readSetting, result, testedState, writeSetting } from "./common.ts";

/**
 * Platform OAuth apps for connectors: one Google Cloud OAuth client (Gmail, Calendar, Drive,
 * Sheets, Analytics) and one LinkedIn app. The client id is stored in platform_settings, the
 * client secret in the platform vault. The test calls the provider's token endpoint with an
 * invalid code, which tells a wrong client apart from a right one without authorising anything.
 */
const NAMES: Record<OAuthFamily, { title: string; secretKey: "google.oauth_client_secret" | "linkedin.oauth_client_secret"; idPattern: RegExp; order: number }> = {
  google: { title: "Google OAuth app", secretKey: "google.oauth_client_secret", idPattern: /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/, order: 70 },
  linkedin: { title: "LinkedIn OAuth app", secretKey: "linkedin.oauth_client_secret", idPattern: /^[a-z0-9]{8,32}$/i, order: 72 },
};

function item(family: OAuthFamily): SetupItem {
  const n = NAMES[family];
  const id = `${family}-oauth-app`;
  const Input = z
    .object({
      client_id: z.string().trim().regex(n.idPattern, "Not a client ID for this provider").optional().or(z.literal("").transform(() => undefined)),
      client_secret: z.string().trim().min(8).max(256).optional().or(z.literal("").transform(() => undefined)),
    })
    .strict();
  return {
    id,
    scope: "platform",
    group: "platform",
    title: n.title,
    order: n.order,
    async actions(ctx) {
      const s = await readSetting<{ client_id?: string }>(ctx.tx, `oauth.${family}.app`);
      return [
        { id: "configure", label: "Configure", fields: [
          { name: "client_id", label: "Client ID", type: "text", required: true, value: s?.client_id ?? null },
          { name: "client_secret", label: "Client secret", type: "secret" },
        ] },
        { id: "test", label: "Test connection" },
        { id: "disconnect", label: "Disconnect", danger: true },
      ];
    },
    async status(ctx) {
      const app = await oauthApp(ctx.deps, family);
      const rec = await readRecord(ctx.tx, id);
      const fp = (await listPlatformSecrets(ctx.tx)).find((s) => s.key === n.secretKey)?.fingerprint ?? null;
      const stored = await readSetting<{ client_id?: string }>(ctx.tx, `oauth.${family}.app`);
      const state = !app ? (stored?.client_id || fp ? "in_progress" : "not_started") : testedState(rec, true);
      return {
        state,
        summary: app ? `Client ${maskId(app.clientId)} from ${app.source}. Redirect URI: ${redirectUri(ctx.deps)}` : `Add the client ID and secret. Redirect URI: ${redirectUri(ctx.deps)}`,
        masked: {
          redirect_uri: redirectUri(ctx.deps),
          ...(app ? { client_id: maskId(app.clientId), source: app.source } : {}),
          ...(fp ? { secret: fp } : {}),
        },
        ...commonStatus(rec),
      };
    },
    async run(ctx, action, input) {
      const user = ctx.principal.id;
      if (action === "configure") {
        const body = parse(Input, input);
        if (!body.client_id && !body.client_secret) throw badRequest("Give a client ID, a client secret or both");
        if (body.client_id) await writeSetting(ctx.tx, `oauth.${family}.app`, { client_id: body.client_id }, user);
        const out = body.client_secret ? await storePlatformSecret(ctx.tx, ctx.deps, n.secretKey, body.client_secret, { environment: "live", actorId: user }) : null;
        await patchRecord(ctx.tx, id, { last_test: null, last_error: null }, user);
        await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user, action: `setup.${family}_oauth.configured`, targetType: "setup_item", targetId: id, metadata: { client_id: body.client_id ? maskId(body.client_id) : null, secret_changed: Boolean(out) } });
        return result(true, "connected", "Saved. Run a test.", out ? { secret_fingerprint: out.fingerprint } : undefined);
      }
      if (action === "disconnect") {
        const a = await deletePlatformSecret(ctx.tx, n.secretKey, user);
        const b = await deleteSetting(ctx.tx, `oauth.${family}.app`);
        await patchRecord(ctx.tx, id, { last_test: null, last_error: null }, user);
        return result(true, "not_started", a || b ? "Removed. Connected accounts keep their tokens until disconnected." : "Nothing stored");
      }
      throw badRequest(`Unsupported action ${action}`);
    },
    async runDirect(ctx, action) {
      if (action !== "test") return undefined;
      const app = await oauthApp(ctx.deps, family);
      if (!app) return result(false, "in_progress", "Client ID and secret are both needed");
      const at = ctx.deps.now().toISOString();
      const r = await checkOAuthApp(ctx.deps, family);
      const err = r.ok ? null : { code: String(r.detail.error ?? "error"), message: String(r.detail.message ?? "Client rejected").split(app.clientSecret).join("[redacted]"), at };
      await ctx.deps.db.platform(async (tx) => {
        await patchRecord(tx, id, r.ok ? { last_test: { ok: true, at, detail: { client_id: maskId(app.clientId), answer: r.detail.answer ?? null } }, last_error: null } : { last_test: { ok: false, at }, last_error: err }, ctx.principal.id);
        if (app.source === "vault") await recordPlatformSecretTest(tx, n.secretKey, { ok: r.ok, detail: r.ok ? { answer: r.detail.answer ?? null } : { error: err!.code } });
      });
      return r.ok ? result(true, "verified", "Client ID and secret accepted") : result(false, "error", err!.message, { error: err });
    },
  };
}

registerSetupItem(item("google"));
registerSetupItem(item("linkedin"));
