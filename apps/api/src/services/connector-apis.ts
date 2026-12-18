import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ConnectorGateway, Deps, HttpResult } from "../deps.ts";
import { OAUTH_SCOPES, OAuthError, accessToken, isOAuth, type OAuthProvider } from "./connector-oauth.ts";

/**
 * Calls to the APIs of the second connector batch: Google (Gmail, Calendar, Drive, Sheets,
 * Analytics Data), LinkedIn Posts, Razorpay and Stripe payment links, and Twilio SMS.
 * Only documented REST endpoints are used, each with the narrowest scope that allows it.
 * Every function here makes real calls through the ConnectorGateway (SSRF-guarded, no
 * redirects); nothing here decides whether a call is allowed: that is checkSend's job.
 */

export const API_PROVIDERS = ["gmail", "google_calendar", "google_drive", "google_sheets", "google_analytics", "linkedin", "razorpay", "stripe", "sms"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];
export function isApiProvider(p: string): p is ApiProvider {
  return (API_PROVIDERS as readonly string[]).includes(p);
}

type Config = Record<string, unknown>;
interface Ctx {
  deps: Deps;
  brandId: string;
}

export class ProviderError extends Error {
  constructor(readonly status: number, message: string, readonly code: string = `http_${status}`) {
    super(message);
    this.name = "ProviderError";
  }
}

function json(r: HttpResult): Record<string, unknown> {
  try {
    const v = JSON.parse(r.body);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The provider's own error message, if it gave one (Google, LinkedIn, Razorpay, Stripe, Twilio shapes). */
function providerMessage(j: Record<string, unknown>): string | null {
  const e = j.error as Record<string, unknown> | string | undefined;
  if (typeof e === "string") return String(j.error_description ?? e);
  if (e && typeof e === "object") return String(e.message ?? e.description ?? e.code ?? "");
  if (typeof j.message === "string") return j.message;
  return null;
}

function expectOk(r: HttpResult, what: string): Record<string, unknown> {
  const j = json(r);
  if (r.status >= 200 && r.status < 300) return j;
  throw new ProviderError(r.status, `${what}: HTTP ${r.status}${providerMessage(j) ? ` ${providerMessage(j)!.slice(0, 300)}` : ""}`);
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const form = (o: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]): [string, string] => [k, String(v)])).toString();

async function bearer(ctx: Ctx, provider: OAuthProvider, secret: string): Promise<{ token: string; scopes: string[] | null }> {
  return accessToken(ctx.deps, ctx.brandId, provider, secret);
}

// Probes ---------------------------------------------------------------------------------------
/** One real authenticated, read-only call per provider. Throws ProviderError/OAuthError on failure. */
export async function probeApi(ctx: Ctx, provider: ApiProvider, secret: string, config: Config): Promise<Record<string, unknown>> {
  const gw = ctx.deps.connectors;
  if (isOAuth(provider) && provider !== "linkedin") {
    const { token, scopes } = await bearer(ctx, provider, secret);
    const need = OAUTH_SCOPES[provider];
    const missing = scopes ? need.filter((s) => !scopes.includes(s)) : [];
    if (missing.length) return { ok: false, error: "missing_scopes", message: "The account did not grant the needed access; connect again and allow it", missing_scopes: missing };
    const auth = { authorization: `Bearer ${token}` };
    switch (provider) {
      case "gmail":
        // gmail.send allows sending only (no profile read), so the check is a token refresh with the scope granted.
        return { ok: true, call: "google.token(refresh)", scope: need[0], account: config.account ?? null, sent: 0 };
      case "google_calendar": {
        const cal = encodeURIComponent(String(config.calendar_id ?? "primary"));
        expectOk(await gw.httpRequest("GET", `https://www.googleapis.com/calendar/v3/calendars/${cal}/events?maxResults=1&fields=kind`, auth), "calendar.events.list");
        return { ok: true, call: "calendar.events.list", calendar_id: config.calendar_id ?? "primary" };
      }
      case "google_drive":
        expectOk(await gw.httpRequest("GET", "https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)", auth), "drive.files.list");
        return { ok: true, call: "drive.files.list", scope: "drive.file (only files Mikxx creates)" };
      case "google_sheets": {
        if (!config.spreadsheet_id) return { ok: false, error: "not_configured", message: "Set the spreadsheet ID first" };
        const j = expectOk(await gw.httpRequest("GET", `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(String(config.spreadsheet_id))}?fields=properties.title,sheets.properties.title`, auth), "sheets.spreadsheets.get");
        const titles = ((j.sheets as { properties?: { title?: string } }[] | undefined) ?? []).map((s) => s.properties?.title);
        const sheet = String(config.sheet_name ?? "Sheet1");
        if (!titles.includes(sheet)) return { ok: false, error: "sheet_missing", message: `The spreadsheet has no tab named "${sheet}"`, tabs: titles.slice(0, 20) };
        return { ok: true, call: "sheets.spreadsheets.get", title: (j.properties as { title?: string } | undefined)?.title ?? null, sheet };
      }
      case "google_analytics": {
        if (!config.property_id) return { ok: false, error: "not_configured", message: "Set the GA4 property ID first" };
        expectOk(await gw.httpRequest("GET", `https://analyticsdata.googleapis.com/v1beta/properties/${String(config.property_id)}/metadata`, auth), "analyticsdata.getMetadata");
        return { ok: true, call: "analyticsdata.getMetadata", property_id: config.property_id };
      }
    }
  }
  switch (provider) {
    case "linkedin": {
      const { token } = await bearer(ctx, "linkedin", secret);
      const j = expectOk(await gw.httpRequest("GET", "https://api.linkedin.com/v2/userinfo", { authorization: `Bearer ${token}` }), "linkedin.userinfo");
      return { ok: true, call: "linkedin.userinfo", member: typeof j.name === "string" ? j.name : null, token_expires_at: config.token_expires_at ?? null };
    }
    case "razorpay": {
      if (!config.key_id) return { ok: false, error: "not_configured", message: "Set the Razorpay key ID first" };
      expectOk(await gw.httpRequest("GET", "https://api.razorpay.com/v1/payments?count=1", { authorization: basic(String(config.key_id), secret) }), "razorpay.payments.list");
      return { ok: true, call: "razorpay.payments.list", mode: String(config.key_id).startsWith("rzp_live_") ? "live" : "test" };
    }
    case "stripe": {
      expectOk(await gw.httpRequest("GET", "https://api.stripe.com/v1/payment_links?limit=1", { authorization: `Bearer ${secret}` }), "stripe.payment_links.list");
      return { ok: true, call: "stripe.payment_links.list", mode: stripeMode(secret) };
    }
    case "sms": {
      if (!config.account_sid) return { ok: false, error: "not_configured", message: "Set the Twilio account SID first" };
      const sid = String(config.account_sid);
      const j = expectOk(await gw.httpRequest("GET", `https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, { authorization: basic(sid, secret) }), "twilio.accounts.fetch");
      if (j.status !== "active") return { ok: false, error: "account_inactive", message: `The Twilio account is ${String(j.status)}` };
      return { ok: true, call: "twilio.accounts.fetch", account_type: j.type ?? null, sent: 0 };
    }
  }
  return { ok: false, error: "no_probe" };
}

export function stripeMode(secret: string): "test" | "live" | "unknown" {
  return /^(sk|rk)_test_/.test(secret) ? "test" : /^(sk|rk)_live_/.test(secret) ? "live" : "unknown";
}

/** Whether the stored key is a test key (Razorpay rzp_test_, Stripe sk_test_/rk_test_). */
export function isTestKey(provider: "razorpay" | "stripe", secret: string | null, config: Config): boolean {
  return provider === "razorpay" ? String(config.key_id ?? "").startsWith("rzp_test_") : secret !== null && stripeMode(secret) === "test";
}

// Actions --------------------------------------------------------------------------------------
export interface Outcome {
  ok: boolean;
  status: number | null;
  externalId: string | null;
  error: string | null;
  /** Safe to store and show (ids, links); never content or personal data beyond the target. */
  result?: Record<string, unknown>;
}

const fail = (r: HttpResult, what: string): Outcome => {
  const msg = providerMessage(json(r));
  return { ok: false, status: r.status, externalId: null, error: `${what}: HTTP ${r.status}${msg ? ` ${msg.slice(0, 300)}` : ""}` };
};
const ok2xx = (r: HttpResult) => r.status >= 200 && r.status < 300;

/** RFC 2047 encoded-word for non-ASCII header values. */
function headerWord(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

export function rfc822(m: { from: string; fromName?: string; to: string; subject: string; text: string }): string {
  const from = m.fromName ? `${headerWord(m.fromName.replace(/"/g, ""))} <${m.from}>` : m.from;
  const body = Buffer.from(m.text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return [`From: ${from}`, `To: ${m.to}`, `Subject: ${headerWord(m.subject)}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", body].join("\r\n");
}

/** LinkedIn "little text": these characters must be escaped in commentary or the post is cut or rejected. */
export function littleText(s: string): string {
  return s.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
}

export async function sendGmail(ctx: Ctx, secret: string, config: Config, r: { to: string; subject: string; text: string }): Promise<Outcome> {
  const { token } = await bearer(ctx, "gmail", secret);
  if (!config.account) throw new OAuthError("no_account", "The connected Google account's address is unknown; connect again");
  const raw = Buffer.from(rfc822({ from: String(config.account), fromName: typeof config.from_name === "string" ? config.from_name : undefined, to: r.to, subject: r.subject, text: r.text })).toString("base64url");
  const res = await ctx.deps.connectors.httpRequest("POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ raw }));
  if (!ok2xx(res)) return fail(res, "gmail.send");
  const j = json(res);
  return { ok: true, status: res.status, externalId: typeof j.id === "string" ? j.id : null, error: null };
}

export async function createCalendarEvent(ctx: Ctx, secret: string, config: Config, r: { summary: string; description?: string; start: string; end: string; attendees: string[] }): Promise<Outcome> {
  const { token } = await bearer(ctx, "google_calendar", secret);
  const cal = encodeURIComponent(String(config.calendar_id ?? "primary"));
  const body = { summary: r.summary, description: r.description, start: { dateTime: r.start }, end: { dateTime: r.end }, attendees: r.attendees.map((email) => ({ email })), guestsCanInviteOthers: false };
  // sendUpdates=none: Google sends no invitation emails.
  const res = await ctx.deps.connectors.httpRequest("POST", `https://www.googleapis.com/calendar/v3/calendars/${cal}/events?sendUpdates=none`, { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify(body));
  if (!ok2xx(res)) return fail(res, "calendar.events.insert");
  const j = json(res);
  return { ok: true, status: res.status, externalId: typeof j.id === "string" ? j.id : null, error: null, result: { link: typeof j.htmlLink === "string" ? j.htmlLink : null } };
}

export async function appendSheetRows(ctx: Ctx, secret: string, config: Config, values: unknown[][]): Promise<Outcome> {
  const { token } = await bearer(ctx, "google_sheets", secret);
  const sheet = String(config.sheet_name ?? "Sheet1").replace(/'/g, "''");
  const range = encodeURIComponent(`'${sheet}'!A1`);
  const res = await ctx.deps.connectors.httpRequest(
    "POST",
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(String(config.spreadsheet_id))}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    { authorization: `Bearer ${token}`, "content-type": "application/json" },
    JSON.stringify({ values }),
  );
  if (!ok2xx(res)) return fail(res, "sheets.values.append");
  const u = (json(res).updates ?? {}) as { updatedRange?: string; updatedRows?: number };
  return { ok: true, status: res.status, externalId: u.updatedRange ?? null, error: null, result: { updated_rows: u.updatedRows ?? values.length } };
}

export async function uploadDriveFile(ctx: Ctx, secret: string, f: { name: string; mime_type: string; content: string }): Promise<Outcome> {
  const { token } = await bearer(ctx, "google_drive", secret);
  const boundary = `mikxx${randomBytes(12).toString("hex")}`;
  const body = [`--${boundary}`, "Content-Type: application/json; charset=UTF-8", "", JSON.stringify({ name: f.name, mimeType: f.mime_type }), `--${boundary}`, `Content-Type: ${f.mime_type}; charset=UTF-8`, "", f.content, `--${boundary}--`, ""].join("\r\n");
  const res = await ctx.deps.connectors.httpRequest("POST", "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink", { authorization: `Bearer ${token}`, "content-type": `multipart/related; boundary=${boundary}` }, body);
  if (!ok2xx(res)) return fail(res, "drive.files.create");
  const j = json(res);
  return { ok: true, status: res.status, externalId: typeof j.id === "string" ? j.id : null, error: null, result: { link: typeof j.webViewLink === "string" ? j.webViewLink : null } };
}

export interface ReportRequest {
  start_date: string;
  end_date: string;
  metrics: string[];
  dimensions: string[];
  limit: number;
}

export async function runAnalyticsReport(ctx: Ctx, secret: string, config: Config, q: ReportRequest): Promise<Record<string, unknown>> {
  const { token } = await bearer(ctx, "google_analytics", secret);
  const res = await ctx.deps.connectors.httpRequest(
    "POST",
    `https://analyticsdata.googleapis.com/v1beta/properties/${String(config.property_id)}:runReport`,
    { authorization: `Bearer ${token}`, "content-type": "application/json" },
    JSON.stringify({ dateRanges: [{ startDate: q.start_date, endDate: q.end_date }], metrics: q.metrics.map((name) => ({ name })), dimensions: q.dimensions.map((name) => ({ name })), limit: q.limit }),
  );
  const j = expectOk(res, "analyticsdata.runReport");
  type Row = { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] };
  const rows = ((j.rows as Row[] | undefined) ?? []).map((r) => ({
    dimensions: (r.dimensionValues ?? []).map((v) => v.value ?? ""),
    metrics: (r.metricValues ?? []).map((v) => v.value ?? ""),
  }));
  return { property_id: config.property_id, dimensions: q.dimensions, metrics: q.metrics, row_count: j.rowCount ?? rows.length, rows };
}

export async function publishLinkedInPost(ctx: Ctx, secret: string, config: Config, r: { text: string; visibility: "PUBLIC" | "CONNECTIONS" }): Promise<Outcome> {
  const { token } = await bearer(ctx, "linkedin", secret);
  if (!config.account_id) throw new OAuthError("no_account", "The LinkedIn member id is unknown; connect again");
  const body = {
    author: `urn:li:person:${String(config.account_id)}`,
    commentary: littleText(r.text),
    visibility: r.visibility,
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };
  const res = await ctx.deps.connectors.httpRequest(
    "POST",
    "https://api.linkedin.com/rest/posts",
    { authorization: `Bearer ${token}`, "content-type": "application/json", "linkedin-version": ctx.deps.config.LINKEDIN_API_VERSION, "x-restli-protocol-version": "2.0.0" },
    JSON.stringify(body),
  );
  if (!ok2xx(res)) return fail(res, "linkedin.posts.create");
  return { ok: true, status: res.status, externalId: res.headers?.["x-restli-id"] ?? null, error: null };
}

export interface PaymentLinkRequest {
  amount: number; // smallest currency unit
  currency: string;
  description: string;
  reference_id?: string;
  customer_email?: string;
  customer_phone?: string;
}

export async function createPaymentLink(ctx: Ctx, provider: "razorpay" | "stripe", secret: string, config: Config, r: PaymentLinkRequest, idempotencyKey: string): Promise<Outcome> {
  const gw = ctx.deps.connectors;
  if (provider === "razorpay") {
    const body = {
      amount: r.amount,
      currency: r.currency.toUpperCase(),
      description: r.description,
      ...(r.reference_id ? { reference_id: r.reference_id } : {}),
      ...(r.customer_email || r.customer_phone ? { customer: { ...(r.customer_email ? { email: r.customer_email } : {}), ...(r.customer_phone ? { contact: r.customer_phone } : {}) } } : {}),
      // Razorpay sends nothing to the customer; whoever uses the link shares it.
      notify: { sms: false, email: false },
      reminder_enable: false,
      notes: { mikxx_delivery: idempotencyKey },
    };
    const res = await gw.httpRequest("POST", "https://api.razorpay.com/v1/payment_links", { authorization: basic(String(config.key_id), secret), "content-type": "application/json" }, JSON.stringify(body));
    if (!ok2xx(res)) return fail(res, "razorpay.payment_links.create");
    const j = json(res);
    return { ok: true, status: res.status, externalId: typeof j.id === "string" ? j.id : null, error: null, result: { url: typeof j.short_url === "string" ? j.short_url : null } };
  }
  const auth = { authorization: `Bearer ${secret}`, "content-type": "application/x-www-form-urlencoded" };
  const price = await gw.httpRequest("POST", "https://api.stripe.com/v1/prices", { ...auth, "idempotency-key": `${idempotencyKey}-price` }, form({ unit_amount: r.amount, currency: r.currency.toLowerCase(), "product_data[name]": r.description }));
  if (!ok2xx(price)) return fail(price, "stripe.prices.create");
  const priceId = json(price).id;
  const link = await gw.httpRequest(
    "POST",
    "https://api.stripe.com/v1/payment_links",
    { ...auth, "idempotency-key": `${idempotencyKey}-link` },
    form({ "line_items[0][price]": String(priceId), "line_items[0][quantity]": 1, "metadata[mikxx_delivery]": idempotencyKey, ...(r.reference_id ? { "metadata[reference_id]": r.reference_id } : {}) }),
  );
  if (!ok2xx(link)) return fail(link, "stripe.payment_links.create");
  const j = json(link);
  return { ok: true, status: link.status, externalId: typeof j.id === "string" ? j.id : null, error: null, result: { url: typeof j.url === "string" ? j.url : null } };
}

export async function sendSms(ctx: Ctx, secret: string, config: Config, r: { to: string; text: string }): Promise<Outcome> {
  const sid = String(config.account_sid);
  const res = await ctx.deps.connectors.httpRequest(
    "POST",
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
    { authorization: basic(sid, secret), "content-type": "application/x-www-form-urlencoded" },
    form({ To: r.to, Body: r.text, ...(config.messaging_service_sid ? { MessagingServiceSid: String(config.messaging_service_sid) } : { From: String(config.from) }) }),
  );
  if (!ok2xx(res)) return fail(res, "twilio.messages.create");
  const j = json(res);
  return { ok: true, status: res.status, externalId: typeof j.sid === "string" ? j.sid : null, error: null };
}

// Inbound payment webhooks -----------------------------------------------------------------------
/** Razorpay: X-Razorpay-Signature is hex HMAC-SHA256 of the raw body with the webhook secret. */
export function verifyRazorpay(secret: string, raw: Buffer, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/** Stripe: Stripe-Signature "t=<ts>,v1=<hex>[,v1=…]" over "<ts>.<raw body>", 5-minute tolerance. */
export function verifyStripe(secret: string, raw: Buffer, header: string | undefined, now: Date, toleranceS = 300): "ok" | "missing" | "stale" | "bad" {
  if (!header) return "missing";
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const v1 = parts.filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "")).map(([, v]) => v);
  if (!t || !/^\d{9,11}$/.test(t) || !v1.length) return "missing";
  if (Math.abs(now.getTime() / 1000 - Number(t)) > toleranceS) return "stale";
  const expected = createHmac("sha256", secret).update(`${t}.`).update(raw).digest();
  return v1.some((v) => timingSafeEqual(expected, Buffer.from(v, "hex"))) ? "ok" : "bad";
}

/** A safe summary of a payment event: ids, amounts and status; no customer details. */
export function paymentSummary(provider: "razorpay" | "stripe", body: Record<string, unknown>): { id: string | null; type: string; object_id: string | null; amount: number | null; currency: string | null; status: string | null } {
  if (provider === "stripe") {
    const o = ((body.data as { object?: Record<string, unknown> } | undefined)?.object ?? {}) as Record<string, unknown>;
    return {
      id: typeof body.id === "string" ? body.id : null,
      type: typeof body.type === "string" ? body.type : "unknown",
      object_id: typeof o.id === "string" ? o.id : null,
      amount: typeof o.amount_total === "number" ? o.amount_total : typeof o.amount === "number" ? o.amount : null,
      currency: typeof o.currency === "string" ? o.currency : null,
      status: typeof o.status === "string" ? o.status : typeof o.payment_status === "string" ? o.payment_status : null,
    };
  }
  const p = (body.payload ?? {}) as Record<string, { entity?: Record<string, unknown> }>;
  const entity = p.payment_link?.entity ?? p.payment?.entity ?? p.order?.entity ?? {};
  return {
    id: null,
    type: typeof body.event === "string" ? body.event : "unknown",
    object_id: typeof entity.id === "string" ? entity.id : null,
    amount: typeof entity.amount === "number" ? entity.amount : null,
    currency: typeof entity.currency === "string" ? entity.currency : null,
    status: typeof entity.status === "string" ? entity.status : null,
  };
}

export type { ConnectorGateway };
