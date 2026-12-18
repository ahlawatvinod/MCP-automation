import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman } from "../auth.ts";
import { one } from "../db.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { findCredentialByProvider, getIntegration } from "../services/credentials.ts";
import { paymentSummary, runAnalyticsReport, verifyRazorpay, verifyStripe } from "../services/connector-apis.ts";
import { finishOAuth, isOAuth, oauthApp, familyOf, redirectUri, startOAuth } from "../services/connector-oauth.ts";
import { policyDenied } from "../errors.ts";
import {
  DriveFile,
  HOSTINGER_SMTP,
  SEND_ACTION,
  SendRequest,
  SheetAppend,
  WebhookDelivery,
  acceptInbound,
  assertDirect,
  executeApprovedSend,
  executeTelegramWebhook,
  listDeliveries,
  maskChat,
  queueDataWrite,
  queueWebhookDelivery,
  readConfig,
  rejectInbound,
  requestSend,
  requestTelegramWebhook,
  saveConfig,
  telegramWebhookSecret,
  verifySignature,
} from "../services/direct-connectors.ts";

/**
 * Direct connectors: config, approval-gated sends, the delivery log, and the two public inbound
 * endpoints (signed custom webhooks and Telegram updates). Tests and activation use the shared
 * /integrations/:provider/test and /activate routes.
 */
for (const action of new Set(Object.values(SEND_ACTION))) registerExecutor(action, (p, { tx, deps, approval }) => executeApprovedSend(tx, deps, approval, p));
registerExecutor("telegram.set_webhook", (p, { tx, deps, approval }) => executeTelegramWebhook(tx, deps, approval, p));

const ProviderParams = z.object({ brandId: z.string().uuid(), id: z.string().regex(/^[a-z_]{2,40}$/) });
const HookParams = z.object({ brandId: z.string().uuid() });
const DeliveriesQuery = z.object({
  provider: z.string().regex(/^[a-z_]{2,40}$/).optional(),
  direction: z.enum(["outbound", "inbound"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ReportBody = z
  .object({
    start_date: z.string().regex(/^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,3}daysAgo)$/),
    end_date: z.string().regex(/^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,3}daysAgo)$/),
    metrics: z.array(z.string().regex(/^[A-Za-z0-9_:]{1,60}$/)).min(1).max(10),
    dimensions: z.array(z.string().regex(/^[A-Za-z0-9_:]{1,60}$/)).max(9).default([]),
    limit: z.number().int().min(1).max(1000).default(100),
  })
  .strict();
const CallbackQuery = z.object({ state: z.string().max(200).optional(), code: z.string().max(2000).optional(), error: z.string().max(200).optional() }).passthrough();
const SendBody = z.object({ request: SendRequest, justification: z.string().max(2000).optional() }).strict();

const INBOUND_LIMIT = { rateLimit: { max: 120, timeWindow: "1 minute" } };

export default async function directConnectorRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;
  const base = deps.config.PUBLIC_BASE_URL.replace(/\/$/, "");

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/connectors/:id/config", { schema: doc("integrations", "A direct connector's non-secret settings and inbound URL", { params: ProviderParams }) }, async (req) => {
      const { brandId, id } = parse(ProviderParams, req.params);
      const provider = assertDirect(id);
      authorize(req, brandId, "brand.read");
      return db.brand(brandId, async (tx) => ({
        provider,
        config: (await readConfig(tx, provider)) ?? {},
        defaults: provider === "hostinger_email" ? HOSTINGER_SMTP : null,
        inbound_url: ["custom_webhook", "telegram", "razorpay", "stripe"].includes(provider) ? `${base}/hooks/${provider === "custom_webhook" ? "custom" : provider}/${brandId}` : null,
        oauth: isOAuth(provider) ? { connected: Boolean(await one(tx, "SELECT 1 FROM credentials WHERE provider = $1 AND label = 'default'", [provider])), app_ready: Boolean(await oauthApp(deps, familyOf(provider))), redirect_uri: redirectUri(deps) } : null,
        webhook_secret_configured: provider === "razorpay" || provider === "stripe" ? Boolean(await one(tx, "SELECT 1 FROM credentials WHERE provider = $1 AND label = 'webhook'", [provider])) : null,
        inbound_secret_configured: provider === "custom_webhook" ? Boolean(await one(tx, "SELECT 1 FROM credentials WHERE provider = 'custom_webhook' AND label = 'inbound'")) : null,
      }));
    });

    s.put("/v1/brands/:brandId/connectors/:id/config", { schema: doc("integrations", "Save a direct connector's non-secret settings (a new destination needs a new test)", { params: ProviderParams }) }, async (req) => {
      const { brandId, id } = parse(ProviderParams, req.params);
      const provider = assertDirect(id);
      const p = authorize(req, brandId, "integrations.manage");
      return db.brand(brandId, (tx) => saveConfig(tx, brandId, provider, req.body ?? {}, actorOf(p)));
    });

    s.post("/v1/brands/:brandId/connectors/:id/send", { schema: doc("integrations", "Request one email, Telegram message or website request (needs approval; sandbox: test recipients only)", { params: ProviderParams, body: SendBody }) }, async (req, reply) => {
      const { brandId, id } = parse(ProviderParams, req.params);
      const provider = assertDirect(id);
      const body = parse(SendBody, req.body);
      const p = authorize(req, brandId, "approvals.request");
      const out = await db.brand(brandId, (tx) => requestSend(tx, deps, brandId, provider, body.request, p, body.justification));
      return reply.status(202).send(out);
    });

    s.post("/v1/brands/:brandId/connectors/custom_webhook/deliver", { schema: doc("integrations", "Queue one signed delivery to the brand's webhook URL (dry_run when transport is dry_run)", { params: BrandParams, body: WebhookDelivery }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(WebhookDelivery, req.body);
      const p = authorize(req, brandId, "workflows.run");
      const a = actorOf(p);
      const out = await db.brand(brandId, (tx) => queueWebhookDelivery(tx, deps, brandId, body, `${a.kind}:${a.id}`));
      return reply.status(202).send(out);
    });

    s.post("/v1/brands/:brandId/connectors/telegram/webhook", { schema: doc("integrations", "Request registering the Telegram webhook (setWebhook; needs approval)", { params: BrandParams }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const p = authorize(req, brandId, "integrations.manage");
      return reply.status(202).send(await db.brand(brandId, (tx) => requestTelegramWebhook(tx, deps, brandId, p)));
    });

    s.post("/v1/brands/:brandId/connectors/:id/oauth/start", { schema: doc("integrations", "Start connecting a Google or LinkedIn account (returns the provider's sign-in URL; one use, 10 minutes)", { params: ProviderParams }) }, async (req) => {
      const { brandId, id } = parse(ProviderParams, req.params);
      if (!isOAuth(id)) throw policyDenied("not_oauth", `${id} does not connect with OAuth`);
      authorize(req, brandId, "credentials.manage");
      const user = requireHuman(req);
      return startOAuth(deps, brandId, id, user.id);
    });

    s.post("/v1/brands/:brandId/connectors/google_sheets/append", { schema: doc("integrations", "Queue appending rows to the connected sheet (verified connector; daily limit; dry_run when transport is dry_run)", { params: BrandParams, body: SheetAppend }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const data = parse(SheetAppend, req.body);
      const a = actorOf(authorize(req, brandId, "workflows.run"));
      return reply.status(202).send(await db.brand(brandId, (tx) => queueDataWrite(tx, deps, brandId, { provider: "google_sheets", data }, `${a.kind}:${a.id}`)));
    });

    s.post("/v1/brands/:brandId/connectors/google_drive/files", { schema: doc("integrations", "Queue creating a text file in the connected Drive (only files Mikxx creates are reachable)", { params: BrandParams, body: DriveFile }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const data = parse(DriveFile, req.body);
      const a = actorOf(authorize(req, brandId, "workflows.run"));
      return reply.status(202).send(await db.brand(brandId, (tx) => queueDataWrite(tx, deps, brandId, { provider: "google_drive", data }, `${a.kind}:${a.id}`)));
    });

    s.post("/v1/brands/:brandId/connectors/google_analytics/report", { schema: doc("integrations", "Run a GA4 Data API report on the connected property (read-only)", { params: BrandParams, body: ReportBody }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ReportBody, req.body);
      authorize(req, brandId, "analytics.read");
      const m = await db.brand(brandId, async (tx) => {
        const integ = await getIntegration(tx, "google_analytics");
        if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw policyDenied("integration_not_verified", "Google Analytics must pass a real test first");
        if (integ.activation_state === "disabled") throw policyDenied("integration_disabled", "Google Analytics is switched off for this brand");
        return { secret: await findCredentialByProvider(tx, deps, brandId, "google_analytics"), config: (await readConfig(tx, "google_analytics")) ?? {} };
      });
      if (!m.secret) throw policyDenied("no_credential", "Connect a Google account first");
      try {
        return await runAnalyticsReport({ deps, brandId }, m.secret, m.config, q);
      } catch (e) {
        const err = e as Error & { status?: number };
        throw policyDenied("provider_error", (err.message ?? "Report failed").slice(0, 300), { http_status: err.status ?? null });
      }
    });

    s.get("/v1/brands/:brandId/connectors/deliveries", { schema: doc("integrations", "Delivery log of the direct connectors (masked targets, no secrets or bodies)", { params: BrandParams, query: DeliveriesQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(DeliveriesQuery, req.query);
      authorize(req, brandId, "brand.read");
      return { items: await db.brand(brandId, (tx) => listDeliveries(tx, q)) };
    });
  });

  // Public inbound endpoints -----------------------------------------------------------------
  // Signed with the brand's custom_webhook "inbound" credential:
  //   X-Mikxx-Timestamp: unix seconds; X-Mikxx-Signature: sha256=hex(HMAC(secret, ts + "." + body))
  //   X-Mikxx-Delivery: unique id (replays are recorded as duplicates and not run again).
  app.post("/hooks/custom/:brandId", { schema: { tags: ["webhooks"], summary: "Signed inbound webhook for a brand (starts workflows on webhook.received)" }, config: INBOUND_LIMIT }, async (req, reply) => {
    const { brandId } = parse(HookParams, req.params);
    const refuse = (status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });
    const ready = await db
      .brand(brandId, async (tx) => {
        const integ = await getIntegration(tx, "custom_webhook");
        const config = (await readConfig(tx, "custom_webhook")) ?? {};
        const secret = await findCredentialByProvider(tx, deps, brandId, "custom_webhook", "inbound");
        return { on: config.inbound_enabled === true && integ.activation_state !== "disabled", secret };
      })
      .catch(() => null);
    // The same answer for an unknown brand and a disabled hook, so brand ids cannot be probed.
    if (!ready || !ready.on || !ready.secret) return refuse(404, "not_found", "No inbound webhook here");
    const h = req.headers;
    const raw = req.rawBody ?? Buffer.alloc(0);
    const v = verifySignature(ready.secret, str(h["x-mikxx-timestamp"]), raw, str(h["x-mikxx-signature"]), deps.now());
    if (v !== "ok") {
      await rejectInbound(deps, brandId, "custom_webhook", `signature_${v}`);
      return refuse(401, `signature_${v}`, v === "stale" ? "Timestamp outside the 5-minute window" : "Invalid or missing signature");
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_body", "Body must be a JSON object");
    const deliveryId = str(h["x-mikxx-delivery"])?.slice(0, 100) || createHash("sha256").update(raw).digest("hex").slice(0, 32);
    const event = typeof body.event === "string" && /^[a-z][a-z0-9_.-]{1,60}$/.test(body.event) ? body.event : "webhook";
    const data = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
    if (JSON.stringify(data).length > 16 * 1024) return refuse(413, "too_large", "Inbound data above 16 KB is not accepted");
    const out = await acceptInbound(deps, brandId, "custom_webhook", {
      externalId: deliveryId,
      kind: "inbound_webhook",
      target: req.ip ?? "",
      summary: { event, keys: Object.keys(data).slice(0, 50) },
      event: "webhook.received",
      payload: { event, data },
    });
    return reply.status(out.duplicate ? 200 : 202).send({ accepted: !out.duplicate, duplicate: out.duplicate, delivery_id: out.delivery_id });
  });

  // OAuth callback for connector accounts (Google, LinkedIn). The state is single-use; the browser
  // goes back to the dashboard with ?connected=<provider> or ?oauth_error=<code>.
  app.get("/oauth/connectors/callback", { schema: { tags: ["oauth"], summary: "Return from Google/LinkedIn sign-in for a connector (stores the token encrypted)", security: [] }, config: INBOUND_LIMIT }, async (req, reply) => {
    const q = parse(CallbackQuery, req.query);
    const out = await finishOAuth(deps, { state: q.state, code: q.code, error: q.error }).catch(() => ({ provider: null, ok: false, error: "server_error" }));
    const dash = (deps.config.DASHBOARD_URL ?? deps.config.PUBLIC_BASE_URL).replace(/\/$/, "");
    const qs = out.ok ? `connected=${encodeURIComponent(String(out.provider))}` : `oauth_error=${encodeURIComponent(out.error ?? "error")}${out.provider ? `&provider=${encodeURIComponent(out.provider)}` : ""}`;
    return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").redirect(`${dash}/integrations?${qs}`, 303);
  });

  // Razorpay and Stripe payment webhooks, signed with the secret saved as the "webhook" credential.
  for (const provider of ["razorpay", "stripe"] as const) {
    app.post(`/hooks/${provider}/:brandId`, { schema: { tags: ["webhooks"], summary: `Signed ${provider === "razorpay" ? "Razorpay" : "Stripe"} webhook for a brand (starts workflows on payment.event)` }, config: INBOUND_LIMIT }, async (req, reply) => {
      const { brandId } = parse(HookParams, req.params);
      const refuse = (status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });
      const ready = await db
        .brand(brandId, async (tx) => {
          const integ = await getIntegration(tx, provider);
          const config = (await readConfig(tx, provider)) ?? {};
          return { on: config.webhook_enabled === true && integ.activation_state !== "disabled", secret: await findCredentialByProvider(tx, deps, brandId, provider, "webhook") };
        })
        .catch(() => null);
      if (!ready || !ready.on || !ready.secret) return refuse(404, "not_found", "No payment webhook here");
      const raw = req.rawBody ?? Buffer.alloc(0);
      const v =
        provider === "razorpay"
          ? verifyRazorpay(ready.secret, raw, str(req.headers["x-razorpay-signature"])) ? "ok" : str(req.headers["x-razorpay-signature"]) ? "bad" : "missing"
          : verifyStripe(ready.secret, raw, str(req.headers["stripe-signature"]), deps.now());
      if (v !== "ok") {
        await rejectInbound(deps, brandId, provider, `signature_${v}`);
        return refuse(401, `signature_${v}`, v === "stale" ? "Timestamp outside the 5-minute window" : "Invalid or missing signature");
      }
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_body", "Body must be a JSON object");
      const sum = paymentSummary(provider, body);
      const eventId = (provider === "razorpay" ? str(req.headers["x-razorpay-event-id"]) : sum.id)?.slice(0, 100) || createHash("sha256").update(raw).digest("hex").slice(0, 32);
      const out = await acceptInbound(deps, brandId, provider, {
        externalId: eventId,
        kind: "payment_event",
        target: sum.object_id ?? "",
        summary: { type: sum.type, object_id: sum.object_id, amount: sum.amount, currency: sum.currency, status: sum.status },
        event: "payment.event",
        payload: { provider, type: sum.type, object_id: sum.object_id, amount: sum.amount, currency: sum.currency, status: sum.status },
      });
      return reply.status(200).send({ accepted: !out.duplicate, duplicate: out.duplicate });
    });
  }

  // Telegram calls this after setWebhook; it echoes our secret in X-Telegram-Bot-Api-Secret-Token.
  app.post("/hooks/telegram/:brandId", { schema: { tags: ["webhooks"], summary: "Telegram bot updates for a brand (secret token required)" }, config: INBOUND_LIMIT }, async (req, reply) => {
    const { brandId } = parse(HookParams, req.params);
    const expected = Buffer.from(telegramWebhookSecret(deps.masterKey, brandId));
    const got = Buffer.from(str(req.headers["x-telegram-bot-api-secret-token"]) ?? "");
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: { code: "bad_secret", message: "Invalid secret token" } });
    const enabled = await db
      .brand(brandId, async (tx) => {
        const integ = await getIntegration(tx, "telegram");
        const config = (await readConfig(tx, "telegram")) ?? {};
        return config.inbound_enabled === true && integ.activation_state !== "disabled";
      })
      .catch(() => false);
    // Telegram retries anything but 2xx, so a switched-off bot answers 200 and drops the update.
    if (!enabled) {
      await rejectInbound(deps, brandId, "telegram", "inbound_disabled");
      return { accepted: false };
    }
    const u = req.body as { update_id?: number; message?: TgMessage; edited_message?: TgMessage; callback_query?: { data?: string; from?: { username?: string }; message?: TgMessage } } | undefined;
    if (!u || typeof u.update_id !== "number") return reply.status(400).send({ error: { code: "bad_body", message: "Not a Telegram update" } });
    const m = u.message ?? u.edited_message ?? u.callback_query?.message;
    const chatId = m?.chat?.id != null ? String(m.chat.id) : null;
    const text = (u.callback_query?.data ?? m?.text ?? "").slice(0, 4096);
    const fromUsername = u.callback_query?.from?.username ?? m?.from?.username ?? null;
    const out = await acceptInbound(deps, brandId, "telegram", {
      externalId: String(u.update_id),
      kind: "telegram_update",
      target: chatId ? maskChat(chatId) : "",
      summary: { type: u.message ? "message" : u.edited_message ? "edited_message" : u.callback_query ? "callback_query" : "other", text_length: text.length },
      event: "telegram.received",
      payload: { update_id: u.update_id, chat_id: chatId, from_username: fromUsername, text },
    });
    return { accepted: !out.duplicate, duplicate: out.duplicate };
  });
}

interface TgMessage {
  text?: string;
  chat?: { id?: number | string };
  from?: { username?: string };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : undefined;
}
