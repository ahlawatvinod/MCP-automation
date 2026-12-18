import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { audit, many, one, platformSetting, type Tx } from "../db.ts";
import type { ConnectorGateway, Deps, SmtpSettings } from "../deps.ts";
import { emitEvent } from "../engine/events.ts";
import { notFound, policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";
import { findCredentialByProvider, getIntegration } from "./credentials.ts";

/**
 * Direct connectors: systems that need no Meta or Google app review.
 *   custom_webhook  outbound deliveries signed with HMAC-SHA256, and signed inbound deliveries
 *   website_api     a site's own HTTPS API with an API key (health check and requests)
 *   smtp            any SMTP server with TLS (465) or STARTTLS (587)
 *   hostinger_email SMTP preset for Hostinger mailboxes (smtp.hostinger.com, 465, TLS)
 *   telegram        Telegram Bot API (getMe, sendMessage, webhook updates)
 *
 * Rules, the same as for WhatsApp and Meta:
 *  - the secret (password, token, signing key) lives encrypted in `credentials`; everything
 *    else is non-secret config in integrations.config and may be shown;
 *  - a connector is "connected" only after a real call succeeded (testIntegration);
 *  - anything that reaches people or publishes (email, Telegram message, website request,
 *    Telegram webhook registration) needs an approval by someone other than the requester;
 *    in sandbox mode it may only go to the configured test recipients;
 *  - every outbound action is a connector_deliveries row; OUTBOUND_TRANSPORT=dry_run records
 *    it as dry_run and makes no call; outbound_paused blocks it.
 */

export const DIRECT_PROVIDERS = ["custom_webhook", "website_api", "smtp", "hostinger_email", "telegram"] as const;
export type DirectProvider = (typeof DIRECT_PROVIDERS)[number];
export function isDirect(p: string): p is DirectProvider {
  return (DIRECT_PROVIDERS as readonly string[]).includes(p);
}
export function assertDirect(p: string): DirectProvider {
  if (!isDirect(p)) throw policyDenied("unknown_provider", `Unknown connector ${p}`);
  return p;
}

/** Hostinger's published mailbox settings (hPanel → Emails → Connect apps and devices). */
export const HOSTINGER_SMTP = { host: "smtp.hostinger.com", port: 465, security: "tls" as const };

// Config -------------------------------------------------------------------------------------
const HttpsUrl = z
  .string()
  .max(500)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "must be an https:// URL without credentials");
const Email = z.string().max(254).regex(/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/, "must be an email address");
const Host = z.string().min(3).max(253).regex(/^[A-Za-z0-9.-]+$/, "must be a hostname");
/** A URL path with no dot segments or empty segments, so prefix checks match what is requested. */
const SafePath = z
  .string()
  .regex(/^\/[A-Za-z0-9/._~-]{0,200}$/)
  .refine((p) => !/(^|\/)\.{1,2}(\/|$)/.test(p) && !p.includes("//"), "must not contain . or .. segments or //");
const ChatId = z.string().regex(/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/, "must be a numeric chat id or @channelname");

const SmtpConfig = z
  .object({
    host: Host,
    port: z.number().int().min(1).max(65535),
    security: z.enum(["tls", "starttls"]),
    username: z.string().min(1).max(254),
    from_address: Email,
    from_name: z.string().max(100).regex(/^[^\r\n<>"]*$/).optional(),
    test_recipients: z.array(Email).max(10).default([]),
  })
  .strict();

export const CONFIG_SCHEMAS = {
  custom_webhook: z
    .object({
      url: HttpsUrl.optional(),
      inbound_enabled: z.boolean().default(false),
      daily_limit: z.number().int().min(1).max(10000).default(1000),
    })
    .strict(),
  website_api: z
    .object({
      base_url: HttpsUrl,
      health_path: SafePath.default("/health"),
      auth: z.enum(["bearer", "x_api_key"]).default("bearer"),
      allowed_paths: z.array(SafePath).max(20).default([]),
    })
    .strict(),
  smtp: SmtpConfig,
  hostinger_email: SmtpConfig.partial({ host: true, port: true, security: true }),
  telegram: z.object({ test_chat_ids: z.array(ChatId).max(10).default([]), inbound_enabled: z.boolean().default(false) }).strict(),
} satisfies Record<DirectProvider, z.ZodType>;

export type DirectConfig = Record<string, unknown>;

export async function readConfig(tx: Tx, provider: DirectProvider): Promise<DirectConfig | null> {
  const row = await one<{ config: DirectConfig }>(tx, "SELECT config FROM integrations WHERE provider = $1", [provider]);
  return row && Object.keys(row.config ?? {}).length ? row.config : null;
}

/** What makes a previous test result stale: changing these sends traffic somewhere else. */
const DESTINATION_KEYS: Record<DirectProvider, string[]> = {
  custom_webhook: ["url"],
  website_api: ["base_url", "health_path", "auth"],
  smtp: ["host", "port", "security", "username"],
  hostinger_email: ["host", "port", "security", "username"],
  telegram: [],
};

export async function saveConfig(tx: Tx, brandId: string, provider: DirectProvider, raw: unknown, actor: { kind: string; id: string }): Promise<{ config: DirectConfig; retest_required: boolean }> {
  const parsed = CONFIG_SCHEMAS[provider].safeParse(raw);
  if (!parsed.success) throw policyDenied("invalid_config", parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; "));
  const config = parsed.data as DirectConfig;
  const before = (await readConfig(tx, provider)) ?? {};
  const moved = DESTINATION_KEYS[provider].some((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(config[k] ?? null));
  const current = await getIntegration(tx, provider);
  const wasVerified = current.status === "sandbox_verified" || current.status === "live_verified";
  const retest = moved && wasVerified;
  await tx.query(
    `INSERT INTO integrations (brand_id, provider, config) VALUES ($1,$2,$3)
     ON CONFLICT (brand_id, provider) DO UPDATE SET config = EXCLUDED.config,
       status = CASE WHEN $4::boolean THEN 'configured' ELSE integrations.status END, updated_at = now()`,
    [brandId, provider, config, retest],
  );
  await audit(tx, { brandId, actorKind: actor.kind as "user", actorId: actor.id, action: "connector.config_saved", targetType: "integration", targetId: provider, metadata: { keys: Object.keys(config), retest_required: retest } });
  return { config, retest_required: retest };
}

function smtpSettings(provider: DirectProvider, c: DirectConfig, password: string): SmtpSettings {
  const preset = provider === "hostinger_email" ? HOSTINGER_SMTP : null;
  const host = String(c.host ?? preset?.host ?? "");
  const port = Number(c.port ?? preset?.port ?? 0);
  const security = String(c.security ?? preset?.security ?? "tls");
  if (!host || !port) throw policyDenied("not_configured", "SMTP host and port are not set");
  return { host, port, secure: security === "tls", username: String(c.username ?? ""), password };
}

function fromHeader(c: DirectConfig): string {
  const name = typeof c.from_name === "string" && c.from_name ? `"${c.from_name}" ` : "";
  return `${name}<${String(c.from_address)}>`;
}

// Signing -------------------------------------------------------------------------------------
export const SIGNATURE_TOLERANCE_S = 300;

/** Mikxx webhook signature: hex HMAC-SHA256 of "<unix seconds>.<raw body>" with the shared secret. */
export function sign(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function verifySignature(secret: string, timestamp: string | undefined, body: Buffer | string, signature: string | undefined, now: Date): "ok" | "missing" | "stale" | "bad" {
  if (!timestamp || !signature || !/^\d{9,11}$/.test(timestamp)) return "missing";
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return "stale";
  const expected = Buffer.from(sign(secret, Number(timestamp), Buffer.isBuffer(body) ? body.toString("utf8") : body));
  const got = Buffer.from(signature);
  return got.length === expected.length && timingSafeEqual(got, expected) ? "ok" : "bad";
}

/** Secret Telegram echoes in X-Telegram-Bot-Api-Secret-Token; derived, so nothing extra is stored. */
export function telegramWebhookSecret(masterKey: Buffer, brandId: string): string {
  return createHmac("sha256", masterKey).update(`telegram-webhook:${brandId}`).digest("hex").slice(0, 48);
}

// Masking -------------------------------------------------------------------------------------
export function maskEmail(e: string): string {
  const [user = "", domain = ""] = e.split("@");
  return `${user.slice(0, 1)}${"•".repeat(Math.max(1, user.length - 1))}@${domain}`;
}
export function maskChat(id: string): string {
  return id.startsWith("@") ? id : `${id.slice(0, 2)}${"•".repeat(Math.max(1, id.length - 4))}${id.slice(-2)}`;
}
export function maskUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname.length > 1 ? "/…" : "/"}`;
  } catch {
    return "";
  }
}
function redact(msg: string, secrets: (string | null | undefined)[]): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out.slice(0, 500);
}

// Probes (a real call each; never throws) ----------------------------------------------------
export async function probeDirect(gw: ConnectorGateway, provider: DirectProvider, secret: string, config: DirectConfig | null, now: Date): Promise<{ ok: boolean; detail: Record<string, unknown> }> {
  try {
    switch (provider) {
      case "custom_webhook": {
        if (!config?.url) return { ok: false, detail: { error: "not_configured", message: "Set the destination URL first (inbound-only hooks are checked with the inbound test)" } };
        const body = JSON.stringify({ id: randomUUID(), type: "mikxx.ping", sent_at: now.toISOString() });
        const ts = Math.floor(now.getTime() / 1000);
        const r = await gw.httpRequest("POST", String(config.url), { "content-type": "application/json", "x-mikxx-event": "mikxx.ping", "x-mikxx-timestamp": String(ts), "x-mikxx-signature": sign(secret, ts, body) }, body);
        const ok = r.status >= 200 && r.status < 300;
        return { ok, detail: { call: "webhook.ping", http_status: r.status, ...(ok ? {} : { error: "http_error", message: `The endpoint answered HTTP ${r.status}` }) } };
      }
      case "website_api": {
        if (!config?.base_url) return { ok: false, detail: { error: "not_configured", message: "Set the site's base URL first" } };
        const url = joinUrl(String(config.base_url), String(config.health_path ?? "/health"));
        const r = await gw.httpRequest("GET", url, authHeaders(config, secret));
        const ok = r.status >= 200 && r.status < 300;
        return { ok, detail: { call: "website.health", http_status: r.status, ...(ok ? {} : { error: "http_error", message: `The site answered HTTP ${r.status}` }) } };
      }
      case "smtp":
      case "hostinger_email": {
        if (!config?.username || !config?.from_address) return { ok: false, detail: { error: "not_configured", message: "Set the SMTP username and sender address first" } };
        const s = smtpSettings(provider, config, secret);
        await gw.smtpVerify(s);
        return { ok: true, detail: { call: "smtp.verify", host: s.host, port: s.port, tls: s.secure ? "implicit" : "starttls", sent: 0 } };
      }
      case "telegram": {
        const me = (await gw.telegram(secret, "getMe", {})) as { id?: number; username?: string; is_bot?: boolean };
        if (!me?.is_bot) return { ok: false, detail: { error: "not_a_bot", message: "The token does not belong to a bot" } };
        return { ok: true, detail: { call: "telegram.getMe", bot_id: me.id ?? null, bot_username: me.username ?? null } };
      }
    }
  } catch (e) {
    const err = e as Error & { status?: number };
    return { ok: false, detail: { error: err.name || "Error", message: redact(err.message, [secret]), http_status: err.status ?? null } };
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
function authHeaders(c: DirectConfig, secret: string): Record<string, string> {
  return c.auth === "x_api_key" ? { "x-api-key": secret } : { authorization: `Bearer ${secret}` };
}

// Send requests (approval-gated) --------------------------------------------------------------
export const SendRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email"), to: Email, subject: z.string().min(1).max(200).regex(/^[^\r\n]*$/), text: z.string().min(1).max(20000) }).strict(),
  z.object({ kind: z.literal("telegram_message"), chat_id: ChatId, text: z.string().min(1).max(4096) }).strict(),
  z
    .object({
      kind: z.literal("website_request"),
      method: z.enum(["POST", "PUT", "PATCH", "DELETE"]).default("POST"),
      path: SafePath,
      body: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
]);
export type SendRequest = z.infer<typeof SendRequest>;

const KIND_FOR: Record<DirectProvider, SendRequest["kind"] | null> = {
  smtp: "email",
  hostinger_email: "email",
  telegram: "telegram_message",
  website_api: "website_request",
  custom_webhook: null,
};
export const SEND_ACTION: Record<SendRequest["kind"], string> = { email: "email.send", telegram_message: "telegram.send", website_request: "website.request" };

function targetOf(r: SendRequest, config: DirectConfig): string {
  if (r.kind === "email") return maskEmail(r.to);
  if (r.kind === "telegram_message") return maskChat(r.chat_id);
  return `${r.method} ${maskUrl(String(config.base_url ?? ""))}${r.path}`;
}

/**
 * Preconditions, checked when the send is requested and again when it runs: the connector passed
 * a real test, is switched on (sandbox or live), outbound is not paused, and in sandbox the
 * recipient is one of the configured test recipients.
 */
export async function checkSend(tx: Tx, provider: DirectProvider, r: SendRequest): Promise<DirectConfig> {
  const expected = KIND_FOR[provider];
  if (!expected || expected !== r.kind) throw policyDenied("wrong_kind", `${provider} cannot send ${r.kind}`);
  const integ = await getIntegration(tx, provider);
  if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw policyDenied("integration_not_verified", `${provider} must pass a real test first; it is ${integ.status}`);
  if (integ.activation_state === "disabled") throw policyDenied("integration_disabled", `${provider} is switched off for this brand`);
  if ((await platformSetting(tx, "outbound_paused", false)) === true) throw policyDenied("platform_paused", "All outbound messaging is paused by a superadmin");
  const config = (await readConfig(tx, provider)) ?? {};
  const sandbox = integ.activation_state === "sandbox";
  if (r.kind === "email" && sandbox && !((config.test_recipients as string[] | undefined) ?? []).map((x) => x.toLowerCase()).includes(r.to.toLowerCase())) {
    throw policyDenied("not_test_recipient", "In sandbox, email goes only to the configured test recipients");
  }
  if (r.kind === "telegram_message" && sandbox && !((config.test_chat_ids as string[] | undefined) ?? []).includes(r.chat_id)) {
    throw policyDenied("not_test_recipient", "In sandbox, Telegram messages go only to the configured test chats");
  }
  if (r.kind === "website_request") {
    const allowed = (config.allowed_paths as string[] | undefined) ?? [];
    if (!allowed.some((p) => r.path === p || r.path.startsWith(p.endsWith("/") ? p : `${p}/`))) {
      throw policyDenied("path_not_allowed", "The path is not in the connector's allowed paths");
    }
  }
  return config;
}

export async function requestSend(tx: Tx, deps: Deps, brandId: string, provider: DirectProvider, r: SendRequest, requestedBy: NewApproval["requestedBy"], justification?: string): Promise<{ approval_required: true; approval_id: string; action: string }> {
  const config = await checkSend(tx, provider, r);
  const action = SEND_ACTION[r.kind];
  const target = targetOf(r, config);
  const a = await requestApproval(tx, deps, {
    brandId,
    action,
    title: r.kind === "email" ? `Email "${r.subject}" to ${target}` : r.kind === "telegram_message" ? `Telegram message to ${target}` : `Website request ${target}`,
    payload: { brand_id: brandId, provider, request: r, target },
    requestedBy,
    justification,
    targetType: "connector",
    // Same request twice while one is pending is refused; different requests may queue.
    targetId: `${provider}:${createHmac("sha256", "dedupe").update(JSON.stringify(r)).digest("hex").slice(0, 16)}`,
  });
  return { approval_required: true, approval_id: a.id, action };
}

/** Approval executor: records the delivery and queues it for the worker. */
export async function executeApprovedSend(tx: Tx, deps: Deps, approval: { id: string; brand_id: string | null }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (!approval.brand_id || brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const provider = assertDirect(String(p.provider));
  const r = SendRequest.parse(p.request);
  const config = await checkSend(tx, provider, r);
  const id = await insertDelivery(tx, brandId, provider, r.kind, targetOf(r, config), { request: r }, `approval:${approval.id}`, approval.id);
  await deps.queue.enqueue("outbound", "connector", { brandId, deliveryId: id }, { jobId: `cd-${id}` });
  return { delivery_id: id, status: "queued", transport: deps.config.OUTBOUND_TRANSPORT };
}

// Telegram webhook registration (approval-gated) ----------------------------------------------
export async function requestTelegramWebhook(tx: Tx, deps: Deps, brandId: string, requestedBy: NewApproval["requestedBy"]): Promise<{ approval_required: true; approval_id: string; url: string }> {
  const integ = await getIntegration(tx, "telegram");
  if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw policyDenied("integration_not_verified", "Telegram must pass a real test first");
  const url = `${deps.config.PUBLIC_BASE_URL.replace(/\/$/, "")}/hooks/telegram/${brandId}`;
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "telegram.set_webhook",
    title: "Point the Telegram bot's updates at Mikxx",
    payload: { brand_id: brandId, provider: "telegram", url },
    requestedBy,
    targetType: "connector",
    targetId: `telegram:webhook:${brandId}`,
  });
  return { approval_required: true, approval_id: a.id, url };
}

export async function executeTelegramWebhook(tx: Tx, deps: Deps, approval: { id: string; brand_id: string | null }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (!approval.brand_id || brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const integ = await getIntegration(tx, "telegram");
  if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw new Error("Telegram is no longer verified; re-test first");
  const id = await insertDelivery(tx, brandId, "telegram", "telegram_set_webhook", maskUrl(String(p.url)), { url: String(p.url) }, `approval:${approval.id}`, approval.id);
  await deps.queue.enqueue("outbound", "connector", { brandId, deliveryId: id }, { jobId: `cd-${id}` });
  return { delivery_id: id, status: "queued", transport: deps.config.OUTBOUND_TRANSPORT };
}

// Custom webhook deliveries (no approval: the destination is the brand's own system) ----------
export const WebhookDelivery = z
  .object({
    event: z.string().regex(/^[a-z][a-z0-9_.-]{1,60}$/),
    data: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export async function queueWebhookDelivery(tx: Tx, deps: Deps, brandId: string, d: z.infer<typeof WebhookDelivery>, requestedBy: string): Promise<{ delivery_id: string; status: string }> {
  const integ = await getIntegration(tx, "custom_webhook");
  if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw policyDenied("integration_not_verified", "The custom webhook must pass a real test first");
  if (integ.activation_state === "disabled") throw policyDenied("integration_disabled", "The custom webhook is switched off for this brand");
  const config = (await readConfig(tx, "custom_webhook")) ?? {};
  if (!config.url) throw policyDenied("not_configured", "No destination URL is set");
  const body = JSON.stringify(d.data);
  if (body.length > 64 * 1024) throw policyDenied("too_large", "Webhook data is larger than 64 KB");
  const sent = await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM connector_deliveries WHERE provider = 'custom_webhook' AND direction = 'outbound' AND created_at > now() - interval '24 hours'");
  const limit = Number(config.daily_limit ?? 1000);
  if ((sent?.n ?? 0) >= limit) throw policyDenied("daily_limit", `The custom webhook's daily limit (${limit}) is reached`);
  const id = await insertDelivery(tx, brandId, "custom_webhook", "webhook", maskUrl(String(config.url)), { event: d.event, data: d.data }, requestedBy, null);
  await deps.queue.enqueue("outbound", "connector", { brandId, deliveryId: id }, { jobId: `cd-${id}` });
  return { delivery_id: id, status: "queued" };
}

async function insertDelivery(tx: Tx, brandId: string, provider: DirectProvider, kind: string, target: string, summary: Record<string, unknown>, by: string, approvalId: string | null): Promise<string> {
  const row = await one<{ id: string }>(
    tx,
    `INSERT INTO connector_deliveries (brand_id, provider, direction, kind, target, summary, status, requested_by, approval_id)
     VALUES ($1,$2,'outbound',$3,$4,$5,'queued',$6,$7) RETURNING id`,
    [brandId, provider, kind, target, summary, by, approvalId],
  );
  await audit(tx, { brandId, actorKind: "system", actorId: by, action: "connector.delivery_queued", targetType: "connector_delivery", targetId: row!.id, metadata: { provider, kind, target } });
  return row!.id;
}

// Worker: perform one queued delivery ---------------------------------------------------------
interface DeliveryRow {
  id: string;
  provider: DirectProvider;
  kind: string;
  target: string;
  summary: Record<string, unknown>;
  status: string;
  attempts: number;
}

export async function processConnectorDelivery(deps: Deps, brandId: string, deliveryId: string): Promise<Record<string, unknown>> {
  // Read, re-check and claim in one transaction; the network call happens outside it.
  const claim = await deps.db.brand(brandId, async (tx) => {
    const d = await one<DeliveryRow>(tx, "SELECT * FROM connector_deliveries WHERE id = $1 FOR UPDATE", [deliveryId]);
    if (!d) throw notFound("Delivery");
    if (d.status !== "queued") return { done: { delivery_id: d.id, status: d.status } };
    const finish = async (status: string, error: string | null) => {
      await tx.query("UPDATE connector_deliveries SET status = $2, error = $3, finished_at = now() WHERE id = $1", [d.id, status, error]);
      await audit(tx, { brandId, actorKind: "system", actorId: "worker:connectors", action: `connector.delivery_${status}`, targetType: "connector_delivery", targetId: d.id, metadata: { provider: d.provider, kind: d.kind, ...(error ? { error } : {}) } });
      return { done: { delivery_id: d.id, status, error } };
    };
    try {
      if (d.kind === "email" || d.kind === "telegram_message" || d.kind === "website_request") await checkSend(tx, d.provider, SendRequest.parse(d.summary.request));
      else {
        const integ = await getIntegration(tx, d.provider);
        if (integ.status !== "sandbox_verified" && integ.status !== "live_verified") throw policyDenied("integration_not_verified", `${d.provider} is ${integ.status}`);
        if (d.kind === "webhook" && integ.activation_state === "disabled") throw policyDenied("integration_disabled", `${d.provider} is switched off`);
        if ((await platformSetting(tx, "outbound_paused", false)) === true) throw policyDenied("platform_paused", "All outbound messaging is paused by a superadmin");
      }
    } catch (e) {
      return finish("blocked", (e as Error).message);
    }
    if (deps.config.OUTBOUND_TRANSPORT === "dry_run") return finish("dry_run", null);
    const secret = await findCredentialByProvider(tx, deps, brandId, d.provider);
    if (!secret) return finish("blocked", "No credential stored");
    const config = (await readConfig(tx, d.provider)) ?? {};
    await tx.query("UPDATE connector_deliveries SET attempts = attempts + 1 WHERE id = $1", [d.id]);
    return { d, secret, config };
  });
  if ("done" in claim) return claim.done as Record<string, unknown>;
  const { d, secret, config } = claim;

  let outcome: { ok: boolean; status: number | null; externalId: string | null; error: string | null };
  try {
    outcome = await perform(deps, brandId, d, secret, config);
  } catch (e) {
    const err = e as Error & { status?: number };
    outcome = { ok: false, status: err.status ?? null, externalId: null, error: redact(`${err.name}: ${err.message}`, [secret]) };
  }
  return deps.db.brand(brandId, async (tx) => {
    const status = outcome.ok ? "sent" : "failed";
    await tx.query("UPDATE connector_deliveries SET status = $2, response_status = $3, external_id = $4, error = $5, finished_at = now() WHERE id = $1", [d.id, status, outcome.status, outcome.externalId, outcome.error]);
    await audit(tx, { brandId, actorKind: "system", actorId: "worker:connectors", action: `connector.delivery_${status}`, targetType: "connector_delivery", targetId: d.id, metadata: { provider: d.provider, kind: d.kind, response_status: outcome.status } });
    return { delivery_id: d.id, status, response_status: outcome.status, error: outcome.error };
  });
}

async function perform(deps: Deps, brandId: string, d: DeliveryRow, secret: string, config: DirectConfig): Promise<{ ok: boolean; status: number | null; externalId: string | null; error: string | null }> {
  const gw = deps.connectors;
  const now = deps.now();
  switch (d.kind) {
    case "webhook": {
      const body = JSON.stringify({ id: d.id, type: String(d.summary.event), brand_id: brandId, created_at: now.toISOString(), data: d.summary.data ?? {} });
      const ts = Math.floor(now.getTime() / 1000);
      const r = await gw.httpRequest("POST", String(config.url), { "content-type": "application/json", "x-mikxx-event": String(d.summary.event), "x-mikxx-delivery": d.id, "x-mikxx-timestamp": String(ts), "x-mikxx-signature": sign(secret, ts, body) }, body);
      const ok = r.status >= 200 && r.status < 300;
      return { ok, status: r.status, externalId: null, error: ok ? null : `HTTP ${r.status}` };
    }
    case "email": {
      const r = SendRequest.parse(d.summary.request) as Extract<SendRequest, { kind: "email" }>;
      const out = await gw.smtpSend(smtpSettings(d.provider, config, secret), { from: fromHeader(config), to: r.to, subject: r.subject, text: r.text });
      const ok = out.accepted > 0 && out.rejected === 0;
      return { ok, status: null, externalId: out.messageId || null, error: ok ? null : "The server rejected the recipient" };
    }
    case "telegram_message": {
      const r = SendRequest.parse(d.summary.request) as Extract<SendRequest, { kind: "telegram_message" }>;
      const m = (await gw.telegram(secret, "sendMessage", { chat_id: r.chat_id, text: r.text, link_preview_options: { is_disabled: true } })) as { message_id?: number };
      return { ok: true, status: 200, externalId: m?.message_id != null ? String(m.message_id) : null, error: null };
    }
    case "telegram_set_webhook": {
      await gw.telegram(secret, "setWebhook", { url: String(d.summary.url), secret_token: telegramWebhookSecret(deps.masterKey, brandId), allowed_updates: ["message", "edited_message", "callback_query"], drop_pending_updates: true });
      return { ok: true, status: 200, externalId: null, error: null };
    }
    case "website_request": {
      const r = SendRequest.parse(d.summary.request) as Extract<SendRequest, { kind: "website_request" }>;
      const body = r.body ? JSON.stringify(r.body) : undefined;
      const res = await gw.httpRequest(r.method as "POST", joinUrl(String(config.base_url), r.path), { ...authHeaders(config, secret), ...(body ? { "content-type": "application/json" } : {}) }, body);
      const ok = res.status >= 200 && res.status < 300;
      return { ok, status: res.status, externalId: null, error: ok ? null : `HTTP ${res.status}` };
    }
  }
  throw new Error(`Unknown delivery kind ${d.kind}`);
}

// Inbound -------------------------------------------------------------------------------------
export async function acceptInbound(
  deps: Deps,
  brandId: string,
  provider: "custom_webhook" | "telegram",
  e: { externalId: string; kind: string; target: string; summary: Record<string, unknown>; event: "webhook.received" | "telegram.received"; payload: Record<string, unknown> },
): Promise<{ delivery_id: string | null; duplicate: boolean }> {
  return deps.db.brand(brandId, async (tx) => {
    const row = await one<{ id: string }>(
      tx,
      `INSERT INTO connector_deliveries (brand_id, provider, direction, kind, target, summary, status, external_id, requested_by, finished_at)
       VALUES ($1,$2,'inbound',$3,$4,$5,'accepted',$6,'inbound',now())
       ON CONFLICT (brand_id, provider, external_id) WHERE direction = 'inbound' AND status = 'accepted' DO NOTHING RETURNING id`,
      [brandId, provider, e.kind, e.target, e.summary, e.externalId],
    );
    if (!row) {
      await tx.query(
        `INSERT INTO connector_deliveries (brand_id, provider, direction, kind, target, summary, status, external_id, requested_by, finished_at)
         VALUES ($1,$2,'inbound',$3,$4,'{}','duplicate',$5,'inbound',now())`,
        [brandId, provider, e.kind, e.target, e.externalId],
      );
      return { delivery_id: null, duplicate: true };
    }
    await emitEvent(tx, brandId, e.event, { delivery_id: row.id, ...e.payload });
    return { delivery_id: row.id, duplicate: false };
  });
}

/** Records a refused inbound delivery (bad signature, stale, disabled), with no body. */
export async function rejectInbound(deps: Deps, brandId: string, provider: "custom_webhook" | "telegram", reason: string): Promise<void> {
  await deps.db.brand(brandId, (tx) =>
    tx.query(
      `INSERT INTO connector_deliveries (brand_id, provider, direction, kind, target, status, error, requested_by, finished_at)
       VALUES ($1,$2,'inbound','rejected','', 'rejected', $3, 'inbound', now())`,
      [brandId, provider, reason],
    ),
  ).catch(() => undefined);
}

export async function listDeliveries(tx: Tx, f: { provider?: string; direction?: string; limit: number }): Promise<Record<string, unknown>[]> {
  return many(
    tx,
    `SELECT id, provider, direction, kind, target, status, attempts, response_status, error, external_id, approval_id, requested_by, created_at, finished_at,
            CASE WHEN kind = 'email' THEN jsonb_build_object('subject', summary->'request'->>'subject')
                 WHEN kind = 'webhook' THEN jsonb_build_object('event', summary->>'event')
                 WHEN kind = 'website_request' THEN jsonb_build_object('method', summary->'request'->>'method', 'path', summary->'request'->>'path')
                 WHEN kind IN ('inbound_webhook','telegram_update') THEN summary - 'data' - 'text'
                 ELSE '{}'::jsonb END AS summary
       FROM connector_deliveries
      WHERE ($1::text IS NULL OR provider = $1) AND ($2::text IS NULL OR direction = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [f.provider ?? null, f.direction ?? null, f.limit],
  );
}

export async function deliveryUsage(tx: Tx, provider: DirectProvider): Promise<Record<string, unknown>> {
  return (await one(
    tx,
    `SELECT count(*) FILTER (WHERE direction = 'outbound')::int AS outbound_24h,
            count(*) FILTER (WHERE direction = 'outbound' AND status = 'sent')::int AS sent_24h,
            count(*) FILTER (WHERE direction = 'outbound' AND status = 'dry_run')::int AS dry_run_24h,
            count(*) FILTER (WHERE direction = 'outbound' AND status IN ('failed','blocked'))::int AS failed_24h,
            count(*) FILTER (WHERE direction = 'inbound' AND status = 'accepted')::int AS inbound_24h,
            count(*) FILTER (WHERE direction = 'inbound' AND status = 'rejected')::int AS rejected_24h
       FROM connector_deliveries WHERE provider = $1 AND created_at > now() - interval '24 hours'`,
    [provider],
  ))!;
}
