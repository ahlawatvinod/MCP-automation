import { randomBytes } from "node:crypto";
import { audit, many } from "../../db.ts";
import { badRequest } from "../../errors.ts";
import { deletePlatformSecret, listPlatformSecrets, storePlatformSecret } from "../platform-secrets.ts";
import { registerSetupItem, type SetupItem } from "../setup.ts";
import { commonStatus, patchRecord, readRecord, result, testedState } from "./common.ts";
import { invalidateWebhookSecrets, metaApp, verifyToken } from "./meta-secrets.ts";

/**
 * Meta webhook configuration. "configure" generates a new random verify token, stores it in
 * the vault and returns it ONCE in the action result so the owner can paste it into the Meta
 * app dashboard (Webhooks → Verify token). That is the only place a secret is ever shown.
 */
const callbackUrl = (base: string) => `${base.replace(/\/+$/, "")}/webhooks/meta`;

const webhooksItem: SetupItem = {
  id: "webhooks",
  scope: "platform",
  group: "meta",
  title: "Webhooks",
  order: 40,
  actions: () => [
    { id: "configure", label: "Generate verify token" },
    { id: "test", label: "Test handshake" },
    { id: "refresh", label: "Refresh" },
    { id: "disconnect", label: "Remove verify token", danger: true },
  ],
  async status(ctx) {
    const token = await verifyToken(ctx.tx, ctx.deps);
    const app = await metaApp(ctx.tx, ctx.deps);
    const fp = (await listPlatformSecrets(ctx.tx)).find((s) => s.key === "meta.webhook_verify_token")?.fingerprint ?? null;
    const rec = await readRecord(ctx.tx, "webhooks");
    const events = await many<{ object: string | null; type: string | null; n: number; last: Date }>(
      ctx.tx,
      `SELECT object, payload->>'type' AS type, count(*)::int AS n, max(received_at) AS last
         FROM webhook_events GROUP BY 1, 2 ORDER BY max(received_at) DESC LIMIT 20`,
    );
    const ready = Boolean(token.token && app.appSecret);
    const state = !token.token && !app.appSecret ? "not_started" : !ready ? "in_progress" : testedState(rec, true);
    const last = events[0]?.last ?? null;
    return {
      state,
      summary: !token.token ? "Generate a verify token" : !app.appSecret ? "App secret missing (Meta Developer App)" : last ? `Last event ${new Date(last).toISOString()}` : "No events received yet",
      masked: {
        callback_url: callbackUrl(ctx.deps.config.PUBLIC_BASE_URL),
        verify_token: token.source === "vault" && fp ? fp : token.source === "env" ? "env" : "none",
        app_secret: app.secretSource ?? "none",
      },
      ...commonStatus(rec),
      last_sync_at: last ? new Date(last).toISOString() : null,
      entries: events.map((e) => ({
        id: `${e.object ?? "unknown"}:${e.type ?? "unknown"}`,
        label: `${e.object ?? "unknown"} · ${e.type ?? "unknown"}`,
        state: "connected" as const,
        masked: { events: String(e.n) },
        last_sync_at: new Date(e.last).toISOString(),
      })),
    };
  },
  async run(ctx, action) {
    const user = ctx.principal.id;
    if (action === "configure") {
      const token = randomBytes(24).toString("base64url");
      const out = await storePlatformSecret(ctx.tx, ctx.deps, "meta.webhook_verify_token", token, { environment: "live", actorId: user });
      await patchRecord(ctx.tx, "webhooks", { last_test: null, last_error: null }, user);
      await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user, action: "setup.webhooks.verify_token_generated", targetType: "platform_secret", targetId: "meta.webhook_verify_token", metadata: { fingerprint: out.fingerprint } });
      invalidateWebhookSecrets(ctx.deps);
      return result(true, "connected", "Copy the verify token now: it is not shown again.", {
        callback_url: callbackUrl(ctx.deps.config.PUBLIC_BASE_URL),
        verify_token: token,
        fingerprint: out.fingerprint,
        shown_once: true,
      });
    }
    if (action === "refresh") return result(true, "connected", "Refreshed");
    if (action === "disconnect") {
      const removed = await deletePlatformSecret(ctx.tx, "meta.webhook_verify_token", user);
      await patchRecord(ctx.tx, "webhooks", { last_test: null, last_error: null }, user);
      invalidateWebhookSecrets(ctx.deps);
      const fallback = Boolean(ctx.deps.config.META_WEBHOOK_VERIFY_TOKEN);
      return result(true, fallback ? "connected" : "not_started", removed ? `Removed${fallback ? "; env fallback in effect" : ""}` : "Nothing stored");
    }
    throw badRequest(`Unsupported action ${action}`);
  },
  // The handshake test calls our own GET route in-process (no network).
  async runDirect(ctx, action) {
    if (action !== "test") return undefined;
    const token = await ctx.deps.db.platform((tx) => verifyToken(tx, ctx.deps));
    const at = ctx.deps.now().toISOString();
    if (!token.token) return result(false, "not_started", "No verify token configured");
    invalidateWebhookSecrets(ctx.deps);
    const challenge = randomBytes(8).toString("hex");
    const qs = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": token.token, "hub.challenge": challenge });
    const res = await ctx.req.server.inject({ method: "GET", url: `/webhooks/meta?${qs}` });
    const ok = res.statusCode === 200 && res.body === challenge;
    const rec = ok
      ? { last_test: { ok: true, at, detail: { handshake: "ok", source: token.source } }, last_error: null }
      : { last_test: { ok: false, at }, last_error: { code: `handshake_${res.statusCode}`, message: "Our webhook route did not echo the challenge", at } };
    await ctx.deps.db.platform((tx) => patchRecord(tx, "webhooks", rec, ctx.principal.id));
    return ok ? result(true, "verified", "Handshake works") : result(false, "error", rec.last_error!.message, { error: rec.last_error });
  },
};

registerSetupItem(webhooksItem);
