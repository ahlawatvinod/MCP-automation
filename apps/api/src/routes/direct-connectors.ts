import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { one } from "../db.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { findCredentialByProvider, getIntegration } from "../services/credentials.ts";
import {
  HOSTINGER_SMTP,
  SendRequest,
  WebhookDelivery,
  acceptInbound,
  assertDirect,
  executeApprovedSend,
  executeTelegramWebhook,
  listDeliveries,
  maskChat,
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
for (const action of ["email.send", "telegram.send", "website.request"]) registerExecutor(action, (p, { tx, deps, approval }) => executeApprovedSend(tx, deps, approval, p));
registerExecutor("telegram.set_webhook", (p, { tx, deps, approval }) => executeTelegramWebhook(tx, deps, approval, p));

const ProviderParams = z.object({ brandId: z.string().uuid(), id: z.string().regex(/^[a-z_]{2,40}$/) });
const HookParams = z.object({ brandId: z.string().uuid() });
const DeliveriesQuery = z.object({
  provider: z.string().regex(/^[a-z_]{2,40}$/).optional(),
  direction: z.enum(["outbound", "inbound"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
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
        inbound_url: provider === "custom_webhook" ? `${base}/hooks/custom/${brandId}` : provider === "telegram" ? `${base}/hooks/telegram/${brandId}` : null,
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
