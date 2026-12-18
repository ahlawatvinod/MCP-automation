import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeProcessors } from "../../apps/worker/src/processors.ts";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";
import { clearTokenCache } from "../../apps/api/src/services/connector-oauth.ts";
import type { HttpMethod, HttpResult } from "../../apps/api/src/deps.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * Second connector batch (migration 0014): Google over OAuth (Gmail, Calendar, Drive, Sheets,
 * Analytics), LinkedIn member posts, Razorpay and Stripe payment links with signed webhooks,
 * and Twilio SMS. The provider APIs are answered by a recording fake routed by URL; every
 * status still comes from a call through the gateway, tokens never reach a response, sends
 * need someone else's approval, and sandbox limits recipients and keys.
 */
let h: Harness;
let brand: string;
let admin: Awaited<ReturnType<typeof createUser>>;
let approver: Awaited<ReturnType<typeof createUser>>;

const GOOGLE_ID = "123456789-abcdefgh.apps.googleusercontent.com";
const GOOGLE_SECRET = "GOCSPX-google-client-secret";
const LINKEDIN_ID = "77abcdefgh12";
const LINKEDIN_SECRET = "linkedin-client-secret-1";
const REFRESH = "1//refresh-token-very-secret";
const ACCESS = "ya29.access-token-secret";
const LI_ACCESS = "AQV-linkedin-access-secret";
const RZP_SECRET = "rzp-key-secret-abcdef";
const STRIPE_TEST = "sk_test_51abcdefghijklmnop";
const STRIPE_LIVE = "sk_live_51abcdefghijklmnop";
const TWILIO_TOKEN = "twilio-auth-token-0123456789";
const TWILIO_SID = `AC${"a".repeat(32)}`;
const SHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

const api = (method: string, url: string, token: string, payload?: unknown) =>
  h.app.inject({ method: method as "GET", url, headers: bearer(token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const B = () => `/v1/brands/${brand}`;
const cred = (provider: string, secret: string, label = "default") => api("POST", `${B()}/credentials`, admin.token, { provider, label, secret, environment: "sandbox" });
const config = (provider: string, body: unknown) => api("PUT", `${B()}/connectors/${provider}/config`, admin.token, body);
const test = (provider: string) => api("POST", `${B()}/integrations/${provider}/test`, admin.token);
const sandbox = (provider: string) => api("POST", `${B()}/integrations/${provider}/activate`, admin.token, { state: "sandbox" });
const send = (provider: string, request: unknown) => api("POST", `${B()}/connectors/${provider}/send`, admin.token, { request });
const approve = (id: string) => api("POST", `${B()}/approvals/${id}/decision`, approver.token, { decision: "approve" });
const deliveries = async () => (await api("GET", `${B()}/connectors/deliveries`, admin.token)).json().items as Record<string, any>[];
const http = () => h.connectors.calls.filter((c) => c.method === "httpRequest").map((c) => ({ method: c.args[0] as string, url: c.args[1] as string, headers: c.args[2] as Record<string, string>, body: c.args[3] as string | undefined }));

async function runOutbound() {
  const p = makeProcessors(h.deps, new BrandRateLimiter(new MemoryCounterStore(), 1000));
  const out: unknown[] = [];
  for (const j of h.queue.take("outbound")) out.push(await p.outbound({ name: j.name, data: j.data }));
  return out as Record<string, any>[];
}

const jsonRes = (status: number, body: unknown, headers?: Record<string, string>): HttpResult => ({ status, body: JSON.stringify(body), ...(headers ? { headers } : {}) });
const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/** Fake provider APIs. Tests change `google` to simulate a narrower grant or errors. */
const google = { scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.send", refreshStatus: 200 };
const twilio = { status: "active" };
function router(method: HttpMethod, url: string, _h: Record<string, string>, body?: string): HttpResult | undefined {
  const u = new URL(url);
  if (u.host === "oauth2.googleapis.com" && u.pathname === "/token") {
    const p = new URLSearchParams(body);
    if (p.get("client_secret") !== GOOGLE_SECRET) return jsonRes(401, { error: "invalid_client" });
    if (p.get("grant_type") === "authorization_code") {
      if (p.get("code") !== "good-code") return jsonRes(400, { error: "invalid_grant", error_description: "Bad Request" });
      return jsonRes(200, { access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: google.scope, id_token: idToken({ email: "owner@brand.example", sub: "10987" }) });
    }
    if (google.refreshStatus !== 200) return jsonRes(google.refreshStatus, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    return jsonRes(200, { access_token: ACCESS, expires_in: 3599, scope: google.scope });
  }
  if (u.host === "www.linkedin.com" && u.pathname === "/oauth/v2/accessToken") {
    const p = new URLSearchParams(body);
    if (p.get("client_secret") !== LINKEDIN_SECRET) return jsonRes(401, { error: "invalid_client" });
    if (p.get("code") !== "good-code") return jsonRes(400, { error: "invalid_request", error_description: "Unable to retrieve access token: authorization code not found" });
    return jsonRes(200, { access_token: LI_ACCESS, expires_in: 5184000, scope: "openid,profile,email,w_member_social", id_token: idToken({ sub: "li-member-9", email: "owner@brand.example", name: "Brand Owner" }) });
  }
  if (u.host === "api.linkedin.com" && u.pathname === "/v2/userinfo") return jsonRes(200, { sub: "li-member-9", name: "Brand Owner" });
  if (u.host === "api.linkedin.com" && u.pathname === "/rest/posts") return { status: 201, body: "", headers: { "x-restli-id": "urn:li:share:7001" } };
  if (u.host === "gmail.googleapis.com") return jsonRes(200, { id: "18c0ffee", threadId: "18c0ffee" });
  if (u.host === "www.googleapis.com" && u.pathname.startsWith("/calendar/v3/calendars/")) {
    return method === "GET" ? jsonRes(200, { kind: "calendar#events" }) : jsonRes(200, { id: "evt123", htmlLink: "https://www.google.com/calendar/event?eid=evt123" });
  }
  if (u.host === "www.googleapis.com" && u.pathname === "/drive/v3/files") return jsonRes(200, { files: [] });
  if (u.host === "www.googleapis.com" && u.pathname === "/upload/drive/v3/files") return jsonRes(200, { id: "file123", webViewLink: "https://drive.google.com/file/d/file123/view" });
  if (u.host === "sheets.googleapis.com" && method === "GET") return jsonRes(200, { properties: { title: "Leads" }, sheets: [{ properties: { title: "Sheet1" } }, { properties: { title: "Leads" } }] });
  if (u.host === "sheets.googleapis.com" && method === "POST") return jsonRes(200, { updates: { updatedRange: "Leads!A2:C3", updatedRows: 2 } });
  if (u.host === "analyticsdata.googleapis.com" && u.pathname.endsWith("/metadata")) return jsonRes(200, { name: "properties/123456/metadata" });
  if (u.host === "analyticsdata.googleapis.com") return jsonRes(200, { rows: [{ dimensionValues: [{ value: "2026-12-01" }], metricValues: [{ value: "42" }] }], rowCount: 1 });
  if (u.host === "api.razorpay.com" && method === "GET") return jsonRes(200, { entity: "collection", count: 0, items: [] });
  if (u.host === "api.razorpay.com") return jsonRes(200, { id: "plink_123", short_url: "https://rzp.io/i/abc" });
  if (u.host === "api.stripe.com" && method === "GET") return jsonRes(200, { object: "list", data: [] });
  if (u.host === "api.stripe.com" && u.pathname === "/v1/prices") return jsonRes(200, { id: "price_123" });
  if (u.host === "api.stripe.com" && u.pathname === "/v1/payment_links") return jsonRes(200, { id: "plink_stripe_1", url: "https://buy.stripe.com/test_abc" });
  if (u.host === "api.twilio.com" && method === "GET") return jsonRes(200, { sid: TWILIO_SID, status: twilio.status, type: "Trial" });
  if (u.host === "api.twilio.com") return jsonRes(201, { sid: "SM123", status: "queued" });
  return undefined;
}

beforeAll(async () => {
  h = await startHarness({ GOOGLE_OAUTH_CLIENT_ID: GOOGLE_ID, GOOGLE_OAUTH_CLIENT_SECRET: GOOGLE_SECRET, LINKEDIN_CLIENT_ID: LINKEDIN_ID, LINKEDIN_CLIENT_SECRET: LINKEDIN_SECRET, PUBLIC_BASE_URL: "https://api.mikxx.test", DASHBOARD_URL: "https://app.mikxx.test" });
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  clearTokenCache();
  h.connectors.calls = [];
  h.connectors.http = [];
  h.connectors.route = router;
  google.scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.send";
  google.refreshStatus = 200;
  twilio.status = "active";
  h.queue.take();
  h.clock.now = new Date();
  h.deps.config.OUTBOUND_TRANSPORT = "meta";
  admin = await createUser(h, "admin@b2.test");
  approver = await createUser(h, "approver@b2.test");
  brand = await createBrand(h, "b2-a");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
});

/** Runs the OAuth round trip the way a browser would. Returns the callback's redirect target. */
async function connect(provider: string, code = "good-code"): Promise<string> {
  const start = await api("POST", `${B()}/connectors/${provider}/oauth/start`, admin.token);
  expect(start.statusCode).toBe(200);
  const state = new URL(start.json().url).searchParams.get("state")!;
  const cb = await h.app.inject({ method: "GET", url: `/oauth/connectors/callback?state=${encodeURIComponent(state)}&code=${code}` });
  expect(cb.statusCode).toBe(303);
  return cb.headers.location as string;
}

describe("Google OAuth connection", () => {
  it("asks only for the connector's scope with PKCE, stores the refresh token encrypted, and never shows it", async () => {
    const start = (await api("POST", `${B()}/connectors/gmail/oauth/start`, admin.token)).json();
    const u = new URL(start.url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: GOOGLE_ID,
      redirect_uri: "https://api.mikxx.test/oauth/connectors/callback",
      scope: "openid email https://www.googleapis.com/auth/gmail.send",
      access_type: "offline",
      prompt: "consent",
      code_challenge_method: "S256",
      response_type: "code",
    });
    expect(u.searchParams.get("state")!.length).toBeGreaterThanOrEqual(43);
    expect(start.url).not.toContain(GOOGLE_SECRET);

    const cb = await h.app.inject({ method: "GET", url: `/oauth/connectors/callback?state=${u.searchParams.get("state")}&code=good-code` });
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe("https://app.mikxx.test/integrations?connected=gmail");
    // The code exchange carried the PKCE verifier and the client secret, server to server.
    const exchange = new URLSearchParams(http().find((c) => c.url === "https://oauth2.googleapis.com/token")!.body);
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code_verifier")!.length).toBeGreaterThanOrEqual(43);

    // The state is single-use.
    const again = await h.app.inject({ method: "GET", url: `/oauth/connectors/callback?state=${u.searchParams.get("state")}&code=good-code` });
    expect(again.headers.location).toBe("https://app.mikxx.test/integrations?oauth_error=invalid_state");

    // Connected means configured, not verified: a test call is still needed.
    const cfg = (await api("GET", `${B()}/connectors/gmail/config`, admin.token)).json();
    expect(cfg.config).toMatchObject({ account: "owner@brand.example", account_id: "10987" });
    expect(cfg.oauth).toMatchObject({ connected: true, app_ready: true });
    const list = (await api("GET", `${B()}/integrations`, admin.token)).json().items;
    expect(list.find((i: { provider: string }) => i.provider === "gmail").status).toBe("configured");

    const t = (await test("gmail")).json();
    expect(t).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "google.token(refresh)", sent: 0 } });

    const bodies = [JSON.stringify(cfg), JSON.stringify(t), (await api("GET", `${B()}/credentials`, admin.token)).body, (await api("GET", `${B()}/integration-center`, admin.token)).body];
    for (const b of bodies) for (const s of [REFRESH, ACCESS, GOOGLE_SECRET]) expect(b).not.toContain(s);
    const center = (await api("GET", `${B()}/integration-center`, admin.token)).json().items.find((i: { key: string }) => i.key === "gmail");
    // Tested but not switched on yet: "disabled" until sandbox activation.
    expect(center).toMatchObject({ status: "disabled", account: { email: "owner@brand.example" } });
    expect(center.scopes.missing).toEqual([]);
  });

  it("records a refusal, a bad code and a narrower grant as failures", async () => {
    const start = (await api("POST", `${B()}/connectors/google_sheets/oauth/start`, admin.token)).json();
    const state = new URL(start.url).searchParams.get("state");
    const denied = await h.app.inject({ method: "GET", url: `/oauth/connectors/callback?state=${state}&error=access_denied` });
    expect(denied.headers.location).toBe("https://app.mikxx.test/integrations?oauth_error=access_denied&provider=google_sheets");
    expect(await connect("google_sheets", "bad-code")).toBe("https://app.mikxx.test/integrations?oauth_error=invalid_grant&provider=google_sheets");
    expect((await h.owner.query("SELECT count(*)::int AS n FROM credentials WHERE provider = 'google_sheets'")).rows[0].n).toBe(0);

    // The person unticked the Sheets permission on Google's consent screen.
    google.scope = "openid https://www.googleapis.com/auth/userinfo.email";
    expect(await connect("google_sheets")).toContain("connected=google_sheets");
    await config("google_sheets", { spreadsheet_id: SHEET_ID, sheet_name: "Leads" });
    const t = (await test("google_sheets")).json();
    expect(t).toMatchObject({ ok: false, status: "failing", result: { error: "missing_scopes", missing_scopes: ["https://www.googleapis.com/auth/spreadsheets"] } });

    // A revoked grant fails the test without leaking the refresh token.
    google.scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/spreadsheets";
    google.refreshStatus = 400;
    clearTokenCache();
    const revoked = (await test("google_sheets")).json();
    expect(revoked).toMatchObject({ ok: false, result: { error: "oauth.invalid_grant" } });
    expect(JSON.stringify(revoked)).not.toContain(REFRESH);
  });

  it("refuses non-OAuth connectors, and keeps the connected account when settings change", async () => {
    expect((await api("POST", `${B()}/connectors/smtp/oauth/start`, admin.token)).json().error.code).toBe("policy.not_oauth");
    await connect("gmail");
    const saved = await config("gmail", { from_name: "Acme", test_recipients: ["qa@example.com"], account: "attacker@evil.example" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({ account: "owner@brand.example", from_name: "Acme" });
  });
});

describe("Gmail and Calendar", () => {
  it("sends one approved email through the Gmail API, to test recipients only in sandbox", async () => {
    await connect("gmail");
    await config("gmail", { from_name: "Acme", test_recipients: ["qa@example.com"] });
    await test("gmail");
    await sandbox("gmail");
    expect((await send("gmail", { kind: "email", to: "someone@else.example", subject: "Hi", text: "x" })).json().error.code).toBe("policy.not_test_recipient");
    const req = (await send("gmail", { kind: "email", to: "qa@example.com", subject: "Hello ✓", text: "Body text" })).json();
    expect(req).toMatchObject({ approval_required: true, action: "email.send" });
    expect((await approve(req.approval_id)).json()).toMatchObject({ executed: true, execution: { ok: true } });
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "sent", external_id: "18c0ffee" });
    const call = http().find((c) => c.url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send")!;
    expect(call.headers.authorization).toBe(`Bearer ${ACCESS}`);
    const raw = Buffer.from(JSON.parse(call.body!).raw, "base64url").toString("utf8");
    expect(raw).toContain("From: Acme <owner@brand.example>\r\n");
    expect(raw).toContain("To: qa@example.com\r\n");
    expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from("Hello ✓").toString("base64")}?=`);
    expect((await deliveries())[0]).toMatchObject({ provider: "gmail", kind: "email", status: "sent", target: "q•@example.com" });
  });

  it("dry_run records the email and makes no Google call", async () => {
    await connect("gmail");
    await config("gmail", { test_recipients: ["qa@example.com"] });
    await test("gmail");
    await sandbox("gmail");
    h.deps.config.OUTBOUND_TRANSPORT = "dry_run";
    const req = (await send("gmail", { kind: "email", to: "qa@example.com", subject: "Hello", text: "x" })).json();
    await approve(req.approval_id);
    h.connectors.calls = [];
    expect((await runOutbound())[0]).toMatchObject({ status: "dry_run" });
    expect(http()).toHaveLength(0);
  });

  it("creates calendar events with no invitation emails, and only test attendees in sandbox", async () => {
    google.scope = "openid https://www.googleapis.com/auth/calendar.events";
    await connect("google_calendar");
    await config("google_calendar", { test_recipients: ["qa@example.com"] });
    expect((await test("google_calendar")).json()).toMatchObject({ ok: true, result: { call: "calendar.events.list", calendar_id: "primary" } });
    await sandbox("google_calendar");
    const ev = { kind: "calendar_event", summary: "Demo", start: "2026-12-20T10:00:00+05:30", end: "2026-12-20T10:30:00+05:30" };
    expect((await send("google_calendar", { ...ev, end: "2026-12-20T09:00:00+05:30" })).json().error.code).toBe("policy.invalid_time");
    expect((await send("google_calendar", { ...ev, attendees: ["stranger@example.com"] })).json().error.code).toBe("policy.not_test_recipient");
    const req = (await send("google_calendar", { ...ev, attendees: ["qa@example.com"] })).json();
    expect(req.action).toBe("calendar.create_event");
    await approve(req.approval_id);
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "evt123", result: { link: expect.stringContaining("evt123") } });
    const call = http().find((c) => c.method === "POST" && c.url.includes("/calendar/v3/"))!;
    expect(call.url).toBe("https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none");
    expect(JSON.parse(call.body!)).toMatchObject({ summary: "Demo", attendees: [{ email: "qa@example.com" }], guestsCanInviteOthers: false });
  });
});

describe("Sheets, Drive and Analytics", () => {
  it("appends rows to the configured tab after a real check, within the daily limit", async () => {
    google.scope = "openid https://www.googleapis.com/auth/spreadsheets";
    await connect("google_sheets");
    expect((await config("google_sheets", { spreadsheet_id: "short" })).statusCode).toBe(422);
    await config("google_sheets", { spreadsheet_id: SHEET_ID, sheet_name: "Missing", daily_limit: 1 });
    expect((await test("google_sheets")).json()).toMatchObject({ ok: false, result: { error: "sheet_missing" } });
    await config("google_sheets", { spreadsheet_id: SHEET_ID, sheet_name: "Leads", daily_limit: 1 });
    expect((await test("google_sheets")).json()).toMatchObject({ ok: true, result: { title: "Leads", sheet: "Leads" } });
    const rows = { values: [["Asha", "+919800000001", 3], ["Ravi", null, true]] };
    expect((await api("POST", `${B()}/connectors/google_sheets/append`, admin.token, rows)).json().error.code).toBe("policy.integration_disabled");
    await sandbox("google_sheets");
    const q = await api("POST", `${B()}/connectors/google_sheets/append`, admin.token, rows);
    expect(q.statusCode).toBe(202);
    expect((await api("POST", `${B()}/connectors/google_sheets/append`, admin.token, rows)).json().error.code).toBe("policy.daily_limit");
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "Leads!A2:C3", result: { updated_rows: 2 } });
    const call = http().find((c) => c.method === "POST" && c.url.startsWith("https://sheets.googleapis.com"))!;
    expect(call.url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Leads'!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`);
    expect(JSON.parse(call.body!)).toEqual(rows);
  });

  it("creates Drive files with a multipart upload and runs read-only GA4 reports", async () => {
    google.scope = "openid https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/analytics.readonly";
    await connect("google_drive");
    expect((await test("google_drive")).json()).toMatchObject({ ok: true, result: { call: "drive.files.list" } });
    await sandbox("google_drive");
    expect((await api("POST", `${B()}/connectors/google_drive/files`, admin.token, { name: "../x", content: "a" })).statusCode).toBe(400);
    await api("POST", `${B()}/connectors/google_drive/files`, admin.token, { name: "leads.csv", mime_type: "text/csv", content: "name,phone\nAsha,1" });
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "file123" });
    const up = http().find((c) => c.url.startsWith("https://www.googleapis.com/upload/drive/v3/files"))!;
    expect(up.headers["content-type"]).toMatch(/^multipart\/related; boundary=mikxx[0-9a-f]+$/);
    expect(up.body).toContain('{"name":"leads.csv","mimeType":"text/csv"}');
    expect(up.body).toContain("name,phone\nAsha,1");

    await connect("google_analytics");
    const report = { start_date: "7daysAgo", end_date: "today", metrics: ["sessions"], dimensions: ["date"] };
    expect((await api("POST", `${B()}/connectors/google_analytics/report`, admin.token, report)).json().error.code).toBe("policy.integration_not_verified");
    await config("google_analytics", { property_id: "123456" });
    expect((await test("google_analytics")).json()).toMatchObject({ ok: true, result: { call: "analyticsdata.getMetadata" } });
    await sandbox("google_analytics");
    const r = await api("POST", `${B()}/connectors/google_analytics/report`, admin.token, report);
    expect(r.json()).toEqual({ property_id: "123456", dimensions: ["date"], metrics: ["sessions"], row_count: 1, rows: [{ dimensions: ["2026-12-01"], metrics: ["42"] }] });
    expect(JSON.parse(http().find((c) => c.url.endsWith(":runReport"))!.body!)).toEqual({ dateRanges: [{ startDate: "7daysAgo", endDate: "today" }], metrics: [{ name: "sessions" }], dimensions: [{ name: "date" }], limit: 100 });
  });
});

describe("LinkedIn", () => {
  it("connects, refuses posts until live, posts only after approval, and reports an expired token", async () => {
    const start = new URL((await api("POST", `${B()}/connectors/linkedin/oauth/start`, admin.token)).json().url);
    expect(start.origin + start.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(start.searchParams.get("scope")).toBe("openid profile email w_member_social");
    expect(start.searchParams.get("code_challenge")).toBeNull();
    const cb = await h.app.inject({ method: "GET", url: `/oauth/connectors/callback?state=${start.searchParams.get("state")}&code=good-code` });
    expect(cb.headers.location).toContain("connected=linkedin");
    const cfg = (await api("GET", `${B()}/connectors/linkedin/config`, admin.token)).json().config;
    expect(cfg).toMatchObject({ account_id: "li-member-9", account_name: "Brand Owner" });
    expect((await test("linkedin")).json()).toMatchObject({ ok: true, result: { call: "linkedin.userinfo", member: "Brand Owner" } });
    await sandbox("linkedin");
    const post = { kind: "linkedin_post", text: "Launch (today) #news" };
    expect((await send("linkedin", post)).json().error.code).toBe("policy.live_required");

    // Live activation is a two-person approval tested in integrations.test; here it is set directly.
    await h.owner.query("UPDATE integrations SET activation_state = 'live' WHERE brand_id = $1 AND provider = 'linkedin'", [brand]);
    const req = (await send("linkedin", post)).json();
    expect(req.action).toBe("linkedin.publish");
    await approve(req.approval_id);
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "urn:li:share:7001" });
    const call = http().find((c) => c.url === "https://api.linkedin.com/rest/posts")!;
    expect(call.headers).toMatchObject({ authorization: `Bearer ${LI_ACCESS}`, "linkedin-version": h.deps.config.LINKEDIN_API_VERSION, "x-restli-protocol-version": "2.0.0" });
    expect(JSON.parse(call.body!)).toMatchObject({ author: "urn:li:person:li-member-9", commentary: "Launch \\(today\\) \\#news", visibility: "CONNECTIONS", lifecycleState: "PUBLISHED" });

    // 61 days later the token has expired.
    h.clock.now = new Date(h.clock.now.getTime() + 61 * 86400000);
    expect((await test("linkedin")).json()).toMatchObject({ ok: false, result: { error: "oauth.token_expired" } });
    const center = (await api("GET", `${B()}/integration-center`, admin.token)).json().items.find((i: { key: string }) => i.key === "linkedin");
    expect(center.status).toBe("expired");
  });
});

describe("Razorpay and Stripe", () => {
  it("creates Razorpay links with test keys in sandbox, within the amount limit, notifying no one", async () => {
    await cred("razorpay", RZP_SECRET);
    await config("razorpay", { key_id: "rzp_live_ABCDEFGH1234", max_amount: 500000 });
    expect((await test("razorpay")).json()).toMatchObject({ ok: true, result: { call: "razorpay.payments.list", mode: "live" } });
    await sandbox("razorpay");
    const link = { kind: "payment_link", amount: 49900, description: "Order 1001", reference_id: "order-1001", customer_email: "buyer@example.com" };
    // A destination change needs a new test; then a live key is still refused in sandbox.
    expect((await send("razorpay", link)).json().error.code).toBe("policy.live_key_in_sandbox");
    await config("razorpay", { key_id: "rzp_test_ABCDEFGH1234", max_amount: 500000 });
    await test("razorpay");
    expect((await send("razorpay", { ...link, amount: 900000 })).json().error.code).toBe("policy.amount_over_limit");
    const req = (await send("razorpay", link)).json();
    expect(req.action).toBe("payment_link.create");
    await approve(req.approval_id);
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "plink_123", result: { url: "https://rzp.io/i/abc" } });
    const call = http().find((c) => c.method === "POST" && c.url === "https://api.razorpay.com/v1/payment_links")!;
    expect(call.headers.authorization).toBe(`Basic ${Buffer.from(`rzp_test_ABCDEFGH1234:${RZP_SECRET}`).toString("base64")}`);
    expect(JSON.parse(call.body!)).toMatchObject({ amount: 49900, currency: "INR", reference_id: "order-1001", customer: { email: "buyer@example.com" }, notify: { sms: false, email: false }, reminder_enable: false });
    const d = (await deliveries())[0]!;
    expect(d).toMatchObject({ kind: "payment_link", target: "499.00 INR", summary: { description: "Order 1001", url: "https://rzp.io/i/abc" } });
    expect(JSON.stringify(await deliveries())).not.toContain(RZP_SECRET);
  });

  it("accepts only correctly signed Razorpay webhooks, once each", async () => {
    const WH = "rzp-webhook-secret-1";
    const body = JSON.stringify({ event: "payment_link.paid", payload: { payment_link: { entity: { id: "plink_123", amount: 49900, currency: "INR", status: "paid", customer: { email: "buyer@example.com" } } } } });
    const post = (sig: string, id = "evt_1") => h.app.inject({ method: "POST", url: `/hooks/razorpay/${brand}`, headers: { "content-type": "application/json", "x-razorpay-signature": sig, "x-razorpay-event-id": id }, payload: body });
    const good = createHmac("sha256", WH).update(body).digest("hex");
    expect((await post(good)).statusCode).toBe(404); // not enabled yet
    await cred("razorpay", RZP_SECRET);
    await cred("razorpay", WH, "webhook");
    await config("razorpay", { key_id: "rzp_test_ABCDEFGH1234", webhook_enabled: true });
    await test("razorpay");
    await sandbox("razorpay");
    expect((await post("0".repeat(64))).statusCode).toBe(401);
    expect((await post(good)).json()).toEqual({ accepted: true, duplicate: false });
    expect((await post(good)).json()).toEqual({ accepted: false, duplicate: true });
    const ev = (await h.owner.query("SELECT payload FROM engine_events WHERE brand_id = $1 AND name = 'payment.event'", [brand])).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toMatchObject({ provider: "razorpay", type: "payment_link.paid", object_id: "plink_123", amount: 49900, currency: "INR", status: "paid" });
    expect(JSON.stringify(ev[0].payload)).not.toContain("buyer@example.com");
  });

  it("creates Stripe links with an idempotent price + link pair and checks Stripe-Signature", async () => {
    await cred("stripe", STRIPE_LIVE);
    await config("stripe", { currency: "inr" });
    expect((await test("stripe")).json()).toMatchObject({ ok: true, result: { mode: "live" } });
    await sandbox("stripe");
    const link = { kind: "payment_link", amount: 2500, description: "Workshop seat" };
    expect((await send("stripe", link)).json().error.code).toBe("policy.live_key_in_sandbox");
    await cred("stripe", STRIPE_TEST);
    const req = (await send("stripe", link)).json();
    await approve(req.approval_id);
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "sent", external_id: "plink_stripe_1", result: { url: "https://buy.stripe.com/test_abc" } });
    const [price, plink] = http().filter((c) => c.method === "POST");
    expect(Object.fromEntries(new URLSearchParams(price!.body))).toEqual({ unit_amount: "2500", currency: "inr", "product_data[name]": "Workshop seat" });
    expect(price!.headers["idempotency-key"]).toBe(`${out!.delivery_id}-price`);
    expect(new URLSearchParams(plink!.body).get("line_items[0][price]")).toBe("price_123");

    const WH = "whsec_stripe_secret";
    await cred("stripe", WH, "webhook");
    await config("stripe", { currency: "inr", webhook_enabled: true });
    const body = JSON.stringify({ id: "evt_9", type: "checkout.session.completed", data: { object: { id: "cs_1", amount_total: 2500, currency: "inr", payment_status: "paid" } } });
    const t = Math.floor(h.clock.now.getTime() / 1000);
    const sig = (ts: number) => `t=${ts},v1=${createHmac("sha256", WH).update(`${ts}.${body}`).digest("hex")}`;
    const post = (s: string) => h.app.inject({ method: "POST", url: `/hooks/stripe/${brand}`, headers: { "content-type": "application/json", "stripe-signature": s }, payload: body });
    expect((await post(sig(t - 600))).json().error.code).toBe("signature_stale");
    expect((await post(`t=${t},v1=${"1".repeat(64)}`)).json().error.code).toBe("signature_bad");
    expect((await post(sig(t))).json()).toEqual({ accepted: true, duplicate: false });
    expect((await post(sig(t))).json()).toEqual({ accepted: false, duplicate: true });
  });
});

describe("Twilio SMS", () => {
  it("checks the account, sends only approved SMS to test numbers in sandbox, and hides the token", async () => {
    await cred("sms", TWILIO_TOKEN);
    expect((await config("sms", { account_sid: TWILIO_SID })).statusCode).toBe(422); // no sender
    await config("sms", { account_sid: TWILIO_SID, from: "+15005550006", test_recipients: ["+919800000001"] });
    twilio.status = "suspended";
    expect((await test("sms")).json()).toMatchObject({ ok: false, result: { error: "account_inactive" } });
    twilio.status = "active";
    expect((await test("sms")).json()).toMatchObject({ ok: true, result: { call: "twilio.accounts.fetch", account_type: "Trial" } });
    await sandbox("sms");
    expect((await send("sms", { kind: "sms", to: "+919811111111", text: "hi" })).json().error.code).toBe("policy.not_test_recipient");
    expect((await send("sms", { kind: "sms", to: "9800000001", text: "hi" })).statusCode).toBe(400);
    const req = (await send("sms", { kind: "sms", to: "+919800000001", text: "Your table is ready" })).json();
    expect(req.action).toBe("sms.send");
    await approve(req.approval_id);
    expect((await runOutbound())[0]).toMatchObject({ status: "sent", external_id: "SM123" });
    const call = http().find((c) => c.method === "POST")!;
    expect(call.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`);
    expect(Object.fromEntries(new URLSearchParams(call.body))).toEqual({ To: "+919800000001", Body: "Your table is ready", From: "+15005550006" });
    const d = await deliveries();
    expect(d[0]).toMatchObject({ kind: "sms", target: "+91••••••••01" });
    expect(JSON.stringify(d)).not.toContain(TWILIO_TOKEN);
  });
});

describe("Platform OAuth app setup items", () => {
  it("check the client with an invalid code and never return the secret", async () => {
    const root = await createUser(h, "root@b2.test", { superadmin: true });
    const run = (item: string, action: string, input: Record<string, unknown> = {}) => api("POST", `/v1/admin/setup/${item}/${action}`, root.token, { input });
    expect((await run("google-oauth-app", "configure", { client_id: "not-a-google-id" })).statusCode).toBe(400);
    expect((await run("google-oauth-app", "configure", { client_id: GOOGLE_ID, client_secret: "wrong-secret-123" })).statusCode).toBe(200);
    const bad = (await run("google-oauth-app", "test")).json();
    expect(bad).toMatchObject({ ok: false, state: "error" });
    expect((await run("google-oauth-app", "configure", { client_secret: GOOGLE_SECRET })).statusCode).toBe(200);
    expect((await run("google-oauth-app", "test")).json()).toMatchObject({ ok: true, state: "verified" });
    const setup = await api("GET", "/v1/admin/setup", root.token);
    const item = setup.json().items.find((i: { id: string }) => i.id === "google-oauth-app");
    expect(item.status).toMatchObject({ state: "verified", masked: { redirect_uri: "https://api.mikxx.test/oauth/connectors/callback", source: "vault" } });
    expect(setup.body).not.toContain(GOOGLE_SECRET);
    // The vault value now wins over the env fallback for new connections.
    const start = new URL((await api("POST", `${B()}/connectors/gmail/oauth/start`, admin.token)).json().url);
    expect(start.searchParams.get("client_id")).toBe(GOOGLE_ID);
    expect((await run("linkedin-oauth-app", "test")).json()).toMatchObject({ ok: true });
  });
});
