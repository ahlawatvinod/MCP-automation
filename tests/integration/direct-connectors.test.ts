import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeProcessors } from "../../apps/worker/src/processors.ts";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";
import { sign, telegramWebhookSecret } from "../../apps/api/src/services/direct-connectors.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * Direct connectors (migration 0013): custom webhooks, website API, SMTP, Hostinger email and
 * Telegram. Every status comes from a real call through the gateway (a recording fake here);
 * sends need an approval by someone else, sandbox limits recipients, dry_run makes no call,
 * and inbound deliveries need a valid signature or secret token.
 */
let h: Harness;
let brand: string;
let admin: Awaited<ReturnType<typeof createUser>>;
let approver: Awaited<ReturnType<typeof createUser>>;

const SMTP_PASSWORD = "smtp-pass-very-secret-1";
const BOT_TOKEN = "123456:AAH-fake-bot-token-secret";
const HOOK_SECRET = "out-signing-secret-0123456789";
const INBOUND_SECRET = "inbound-signing-secret-987654321";
const SITE_KEY = "site-api-key-abcdef123456";

const api = (method: string, url: string, token: string, payload?: unknown) =>
  h.app.inject({ method: method as "GET", url, headers: bearer(token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const B = () => `/v1/brands/${brand}`;
const cred = (provider: string, secret: string, label = "default") => api("POST", `${B()}/credentials`, admin.token, { provider, label, secret, environment: "sandbox" });
const config = (provider: string, body: unknown) => api("PUT", `${B()}/connectors/${provider}/config`, admin.token, body);
const test = (provider: string) => api("POST", `${B()}/integrations/${provider}/test`, admin.token);
const sandbox = (provider: string) => api("POST", `${B()}/integrations/${provider}/activate`, admin.token, { state: "sandbox" });
const approve = (id: string) => api("POST", `${B()}/approvals/${id}/decision`, approver.token, { decision: "approve" });
const deliveries = async () => (await api("GET", `${B()}/connectors/deliveries`, admin.token)).json().items as Record<string, any>[];
const calls = (method: string) => h.connectors.calls.filter((c) => c.method === method);

async function runOutbound() {
  const p = makeProcessors(h.deps, new BrandRateLimiter(new MemoryCounterStore(), 1000));
  const out: unknown[] = [];
  for (const j of h.queue.take("outbound")) out.push(await p.outbound({ name: j.name, data: j.data }));
  return out as Record<string, any>[];
}

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  h.connectors.calls = [];
  h.connectors.http = [];
  h.queue.take();
  h.deps.config.OUTBOUND_TRANSPORT = "meta";
  admin = await createUser(h, "admin@dc.test");
  approver = await createUser(h, "approver@dc.test");
  brand = await createBrand(h, "dc-a");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
});

describe("SMTP and Hostinger email", () => {
  it("is verified only by a real login, and a failure is recorded without the password", async () => {
    expect((await cred("smtp", SMTP_PASSWORD)).statusCode).toBe(201);
    // No settings yet: the test cannot pass.
    let t = (await test("smtp")).json();
    expect(t).toMatchObject({ ok: false, status: "failing", result: { error: "not_configured" } });
    expect(calls("smtpVerify")).toHaveLength(0);

    const bad = await config("smtp", { host: "mail.example.com", port: 587, security: "starttls", username: "u@example.com", from_address: "not-an-email" });
    expect(bad.statusCode).toBe(422);
    expect((await config("smtp", { host: "mail.example.com", port: 587, security: "starttls", username: "u@example.com", from_address: "hello@example.com", test_recipients: ["qa@example.com"] })).statusCode).toBe(200);

    h.connectors.failNext = Object.assign(new Error(`535 auth failed for ${SMTP_PASSWORD}`), { name: "SmtpAuthError" });
    t = (await test("smtp")).json();
    expect(t).toMatchObject({ ok: false, status: "failing", result: { error: "SmtpAuthError" } });
    expect(JSON.stringify(t)).not.toContain(SMTP_PASSWORD);

    t = (await test("smtp")).json();
    expect(t).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "smtp.verify", host: "mail.example.com", port: 587, tls: "starttls", sent: 0 } });
    expect(calls("smtpVerify").at(-1)!.args[0]).toEqual({ host: "mail.example.com", port: 587, secure: false, username: "u@example.com", password: SMTP_PASSWORD });
    expect(calls("smtpSend")).toHaveLength(0);

    // Moving to another server makes the old result stale.
    const moved = (await config("smtp", { host: "smtp.other.example", port: 465, security: "tls", username: "u@example.com", from_address: "hello@example.com" })).json();
    expect(moved.retest_required).toBe(true);
    const list = (await api("GET", `${B()}/integrations`, admin.token)).json().items;
    expect(list.find((i: { provider: string }) => i.provider === "smtp").status).toBe("configured");
  });

  it("uses Hostinger's published SMTP settings when only the mailbox is given", async () => {
    await cred("hostinger_email", SMTP_PASSWORD);
    await config("hostinger_email", { username: "team@brand.example", from_address: "team@brand.example" });
    const cfg = (await api("GET", `${B()}/connectors/hostinger_email/config`, admin.token)).json();
    expect(cfg.defaults).toEqual({ host: "smtp.hostinger.com", port: 465, security: "tls" });
    expect((await test("hostinger_email")).json().ok).toBe(true);
    expect(calls("smtpVerify")[0]!.args[0]).toMatchObject({ host: "smtp.hostinger.com", port: 465, secure: true });
  });

  it("sends one email only after another person approves, and only to test recipients in sandbox", async () => {
    await cred("smtp", SMTP_PASSWORD);
    await config("smtp", { host: "mail.example.com", port: 465, security: "tls", username: "u@example.com", from_address: "hello@example.com", from_name: "Acme", test_recipients: ["qa@example.com"] });
    const email = { kind: "email", to: "qa@example.com", subject: "Hello", text: "Body" };

    // Not verified yet.
    expect((await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: email })).json().error.code).toBe("policy.integration_not_verified");
    await test("smtp");
    // Verified but switched off.
    expect((await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: email })).json().error.code).toBe("policy.integration_disabled");
    expect((await sandbox("smtp")).statusCode).toBe(200);
    // Sandbox: other recipients are refused.
    const other = await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: { ...email, to: "someone@else.example" } });
    expect(other.json().error.code).toBe("policy.not_test_recipient");
    // Wrong kind for the connector.
    expect((await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: { kind: "telegram_message", chat_id: "42", text: "x" } })).json().error.code).toBe("policy.wrong_kind");

    const req = await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: email });
    expect(req.statusCode).toBe(202);
    expect(req.json()).toMatchObject({ approval_required: true, action: "email.send" });
    expect(calls("smtpSend")).toHaveLength(0);

    // The requester cannot approve their own request.
    const self = await api("POST", `${B()}/approvals/${req.json().approval_id}/decision`, admin.token, { decision: "approve" });
    expect(self.statusCode).toBe(403);

    const d = await approve(req.json().approval_id);
    expect(d.statusCode).toBe(200);
    expect(d.json().execution).toMatchObject({ ok: true, result: { status: "queued" } });
    expect(calls("smtpSend")).toHaveLength(0); // the worker sends, not the approval

    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "sent" });
    expect(calls("smtpSend")).toHaveLength(1);
    expect(calls("smtpSend")[0]!.args[1]).toEqual({ from: '"Acme" <hello@example.com>', to: "qa@example.com", subject: "Hello", text: "Body" });

    const log = await deliveries();
    expect(log[0]).toMatchObject({ provider: "smtp", kind: "email", status: "sent", target: "q•@example.com", summary: { subject: "Hello" } });
    expect(JSON.stringify(log)).not.toContain("Body");
  });

  it("records dry_run and makes no call when the transport is dry_run", async () => {
    await cred("smtp", SMTP_PASSWORD);
    await config("smtp", { host: "mail.example.com", port: 465, security: "tls", username: "u", from_address: "hello@example.com", test_recipients: ["qa@example.com"] });
    await test("smtp");
    await sandbox("smtp");
    const req = await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: { kind: "email", to: "qa@example.com", subject: "S", text: "T" } });
    await approve(req.json().approval_id);
    h.deps.config.OUTBOUND_TRANSPORT = "dry_run";
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "dry_run" });
    expect(calls("smtpSend")).toHaveLength(0);
  });

  it("blocks an approved email if the connector was switched off before the worker ran", async () => {
    await cred("smtp", SMTP_PASSWORD);
    await config("smtp", { host: "mail.example.com", port: 465, security: "tls", username: "u", from_address: "hello@example.com", test_recipients: ["qa@example.com"] });
    await test("smtp");
    await sandbox("smtp");
    const req = await api("POST", `${B()}/connectors/smtp/send`, admin.token, { request: { kind: "email", to: "qa@example.com", subject: "S", text: "T" } });
    await approve(req.json().approval_id);
    await api("POST", `${B()}/integrations/smtp/activate`, admin.token, { state: "disabled" });
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "blocked" });
    expect(calls("smtpSend")).toHaveLength(0);
  });
});

describe("Telegram", () => {
  it("checks the token with getMe, sends to test chats after approval and registers the webhook with a secret", async () => {
    await cred("telegram", BOT_TOKEN);
    const t = (await test("telegram")).json();
    expect(t).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "telegram.getMe", bot_username: "mikxx_test_bot" } });
    expect(JSON.stringify(t)).not.toContain(BOT_TOKEN);

    await config("telegram", { test_chat_ids: ["123456789"], inbound_enabled: true });
    await sandbox("telegram");
    expect((await api("POST", `${B()}/connectors/telegram/send`, admin.token, { request: { kind: "telegram_message", chat_id: "999", text: "hi" } })).json().error.code).toBe("policy.not_test_recipient");
    const req = await api("POST", `${B()}/connectors/telegram/send`, admin.token, { request: { kind: "telegram_message", chat_id: "123456789", text: "hi" } });
    expect(req.json().action).toBe("telegram.send");
    await approve(req.json().approval_id);
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "sent" });
    const send = calls("telegram").find((c) => c.args[1] === "sendMessage")!;
    expect(send.args[0]).toBe(BOT_TOKEN);
    expect(send.args[2]).toMatchObject({ chat_id: "123456789", text: "hi" });

    const wh = await api("POST", `${B()}/connectors/telegram/webhook`, admin.token);
    expect(wh.statusCode).toBe(202);
    expect(wh.json().url).toMatch(new RegExp(`/hooks/telegram/${brand}$`));
    await approve(wh.json().approval_id);
    await runOutbound();
    const set = calls("telegram").find((c) => c.args[1] === "setWebhook")!;
    expect(set.args[2]).toMatchObject({ url: wh.json().url, secret_token: telegramWebhookSecret(h.deps.masterKey, brand) });
  });

  it("accepts updates only with the secret token, once per update id, and starts telegram.received", async () => {
    await cred("telegram", BOT_TOKEN);
    await test("telegram");
    await config("telegram", { inbound_enabled: true });
    await sandbox("telegram");
    const update = { update_id: 77, message: { message_id: 1, text: "/start", chat: { id: 555000111 }, from: { username: "alice" } } };
    const url = `/hooks/telegram/${brand}`;
    expect((await h.app.inject({ method: "POST", url, payload: update })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "POST", url, payload: update, headers: { "x-telegram-bot-api-secret-token": "x".repeat(48) } })).statusCode).toBe(401);
    const headers = { "x-telegram-bot-api-secret-token": telegramWebhookSecret(h.deps.masterKey, brand) };
    const ok = await h.app.inject({ method: "POST", url, payload: update, headers });
    expect(ok.json()).toEqual({ accepted: true, duplicate: false });
    expect((await h.app.inject({ method: "POST", url, payload: update, headers })).json()).toEqual({ accepted: false, duplicate: true });
    const ev = (await h.owner.query("SELECT payload FROM engine_events WHERE brand_id = $1 AND name = 'telegram.received'", [brand])).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toMatchObject({ update_id: 77, chat_id: "555000111", from_username: "alice", text: "/start" });
    // Another brand's secret does not work here.
    const other = await createBrand(h, "dc-b");
    expect((await h.app.inject({ method: "POST", url, payload: { ...update, update_id: 78 }, headers: { "x-telegram-bot-api-secret-token": telegramWebhookSecret(h.deps.masterKey, other) } })).statusCode).toBe(401);
  });
});

describe("custom webhooks", () => {
  it("verifies the URL with a signed ping and delivers signed events, dry_run aware and limited per day", async () => {
    await cred("custom_webhook", HOOK_SECRET);
    expect((await config("custom_webhook", { url: "http://insecure.example/hook" })).statusCode).toBe(422);
    await config("custom_webhook", { url: "https://hooks.example.com/mikxx", daily_limit: 2 });
    h.connectors.http.push({ status: 500, body: "boom" });
    expect((await test("custom_webhook")).json()).toMatchObject({ ok: false, status: "failing", result: { http_status: 500 } });
    const t = (await test("custom_webhook")).json();
    expect(t).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "webhook.ping", http_status: 200 } });
    const [method, url, headers, body] = calls("httpRequest").at(-1)!.args as [string, string, Record<string, string>, string];
    expect([method, url]).toEqual(["POST", "https://hooks.example.com/mikxx"]);
    expect(headers["x-mikxx-signature"]).toBe(sign(HOOK_SECRET, Number(headers["x-mikxx-timestamp"]), body));
    expect(JSON.parse(body).type).toBe("mikxx.ping");

    // Switched off: no deliveries.
    expect((await api("POST", `${B()}/connectors/custom_webhook/deliver`, admin.token, { event: "lead.won", data: { id: 1 } })).json().error.code).toBe("policy.integration_disabled");
    await sandbox("custom_webhook");
    const q = await api("POST", `${B()}/connectors/custom_webhook/deliver`, admin.token, { event: "lead.won", data: { id: 1 } });
    expect(q.statusCode).toBe(202);
    const [out] = await runOutbound();
    expect(out).toMatchObject({ status: "sent", response_status: 200 });
    const [, , dh, db] = calls("httpRequest").at(-1)!.args as [string, string, Record<string, string>, string];
    expect(dh["x-mikxx-event"]).toBe("lead.won");
    expect(dh["x-mikxx-delivery"]).toBe(q.json().delivery_id);
    expect(dh["x-mikxx-signature"]).toBe(sign(HOOK_SECRET, Number(dh["x-mikxx-timestamp"]), db));
    expect(JSON.parse(db)).toMatchObject({ id: q.json().delivery_id, type: "lead.won", brand_id: brand, data: { id: 1 } });

    h.deps.config.OUTBOUND_TRANSPORT = "dry_run";
    await api("POST", `${B()}/connectors/custom_webhook/deliver`, admin.token, { event: "lead.won", data: { id: 2 } });
    const before = calls("httpRequest").length;
    expect((await runOutbound())[0]).toMatchObject({ status: "dry_run" });
    expect(calls("httpRequest")).toHaveLength(before);
    // Daily limit (2) reached.
    expect((await api("POST", `${B()}/connectors/custom_webhook/deliver`, admin.token, { event: "lead.won", data: {} })).json().error.code).toBe("policy.daily_limit");
  });

  it("accepts signed inbound deliveries once, refuses bad, stale and unsigned ones, and starts webhook.received", async () => {
    const url = `/hooks/custom/${brand}`;
    const now = Math.floor(h.clock.now.getTime() / 1000);
    const payload = JSON.stringify({ event: "order.paid", data: { order: "A-1", amount: 499 } });
    const signed = (ts: number, secret = INBOUND_SECRET, id = "dlv-1") => ({ "content-type": "application/json", "x-mikxx-timestamp": String(ts), "x-mikxx-signature": sign(secret, ts, payload), "x-mikxx-delivery": id });

    // Not enabled: same answer as an unknown brand.
    expect((await h.app.inject({ method: "POST", url, payload, headers: signed(now) })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "POST", url: `/hooks/custom/00000000-0000-4000-8000-000000000999`, payload, headers: signed(now) })).statusCode).toBe(404);

    await cred("custom_webhook", HOOK_SECRET);
    await cred("custom_webhook", INBOUND_SECRET, "inbound");
    await config("custom_webhook", { inbound_enabled: true });
    await api("POST", `${B()}/integrations/custom_webhook/activate`, admin.token, { state: "sandbox" });

    expect((await h.app.inject({ method: "POST", url, payload, headers: { "content-type": "application/json" } })).json().error.code).toBe("signature_missing");
    expect((await h.app.inject({ method: "POST", url, payload, headers: signed(now, "wrong-secret-xxxxxxxx") })).json().error.code).toBe("signature_bad");
    expect((await h.app.inject({ method: "POST", url, payload, headers: signed(now - 600) })).json().error.code).toBe("signature_stale");
    // The outbound secret is not the inbound one.
    expect((await h.app.inject({ method: "POST", url, payload, headers: signed(now, HOOK_SECRET) })).statusCode).toBe(401);

    const ok = await h.app.inject({ method: "POST", url, payload, headers: signed(now) });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ accepted: true, duplicate: false });
    const again = await h.app.inject({ method: "POST", url, payload, headers: signed(now) });
    expect(again.json()).toMatchObject({ accepted: false, duplicate: true });

    const ev = (await h.owner.query("SELECT payload FROM engine_events WHERE brand_id = $1 AND name = 'webhook.received'", [brand])).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toMatchObject({ event: "order.paid", data: { order: "A-1", amount: 499 } });

    const log = (await api("GET", `${B()}/connectors/deliveries?direction=inbound`, admin.token)).json().items;
    expect(log.map((d: { status: string }) => d.status).sort()).toEqual(["accepted", "duplicate", "rejected", "rejected", "rejected", "rejected"]);
    expect(JSON.stringify(log)).not.toContain("A-1");
  });
});

describe("website API", () => {
  it("checks the health path with the key and sends changing requests only to allowed paths after approval", async () => {
    await cred("website_api", SITE_KEY);
    await config("website_api", { base_url: "https://site.example.com/api/", health_path: "/status", auth: "x_api_key", allowed_paths: ["/pages"] });
    const t = (await test("website_api")).json();
    expect(t).toMatchObject({ ok: true, result: { call: "website.health", http_status: 200 } });
    expect(calls("httpRequest")[0]!.args.slice(0, 3)).toEqual(["GET", "https://site.example.com/api/status", { "x-api-key": SITE_KEY }]);
    expect(JSON.stringify(t)).not.toContain(SITE_KEY);

    await sandbox("website_api");
    expect((await api("POST", `${B()}/connectors/website_api/send`, admin.token, { request: { kind: "website_request", path: "/admin/users" } })).json().error.code).toBe("policy.path_not_allowed");
    expect((await api("POST", `${B()}/connectors/website_api/send`, admin.token, { request: { kind: "website_request", path: "/pagesx" } })).json().error.code).toBe("policy.path_not_allowed");
    // Dot segments would be normalised away by the URL parser and escape the allowed prefix.
    for (const path of ["/pages/../admin", "/pages/./x", "/pages//x", "/pages/.."]) {
      expect((await api("POST", `${B()}/connectors/website_api/send`, admin.token, { request: { kind: "website_request", path } })).statusCode, path).toBe(400);
    }
    const req = await api("POST", `${B()}/connectors/website_api/send`, admin.token, { request: { kind: "website_request", method: "PUT", path: "/pages/home", body: { title: "Hi" } } });
    expect(req.json()).toMatchObject({ approval_required: true, action: "website.request" });
    await approve(req.json().approval_id);
    expect((await runOutbound())[0]).toMatchObject({ status: "sent" });
    expect(calls("httpRequest").at(-1)!.args).toEqual(["PUT", "https://site.example.com/api/pages/home", { "x-api-key": SITE_KEY, "content-type": "application/json" }, '{"title":"Hi"}']);
  });
});

describe("integration center and secrets", () => {
  it("shows the new connectors with genuine status and never returns a secret", async () => {
    await cred("telegram", BOT_TOKEN);
    await cred("custom_webhook", HOOK_SECRET);
    await cred("custom_webhook", INBOUND_SECRET, "inbound");
    await config("custom_webhook", { url: "https://hooks.example.com/x", inbound_enabled: true });
    let c = (await api("GET", `${B()}/integration-center`, admin.token)).json();
    const it = (k: string) => c.items.find((i: { key: string }) => i.key === k);
    expect(it("telegram").status).toBe("pending"); // stored, never tested
    await test("telegram");
    await sandbox("telegram");
    c = (await api("GET", `${B()}/integration-center`, admin.token)).json();
    expect(it("telegram").status).toBe("connected");
    expect(it("custom_webhook").webhooks).toMatchObject({ callback_url: expect.stringMatching(new RegExp(`/hooks/custom/${brand}$`)), signature_secret_configured: true, inbound_enabled: true });
    expect(it("telegram").usage).toMatchObject({ outbound_24h: 0, inbound_24h: 0 });
    const all = JSON.stringify(c) + JSON.stringify((await api("GET", `${B()}/connectors/custom_webhook/config`, admin.token)).json()) + JSON.stringify(await deliveries());
    for (const s of [BOT_TOKEN, HOOK_SECRET, INBOUND_SECRET]) expect(all).not.toContain(s);

    // Disconnect removes both custom webhook secrets.
    const d = await api("POST", `${B()}/integrations/custom_webhook/disconnect`, admin.token);
    expect(d.json()).toMatchObject({ status: "not_configured", credentials_removed: 2 });
  });

  it("refuses config writes without integrations.manage and unknown connectors", async () => {
    const viewer = await createUser(h, "viewer@dc.test");
    await addMember(h, viewer.id, brand, "viewer");
    expect((await api("PUT", `${B()}/connectors/smtp/config`, viewer.token, { host: "x.example", port: 465, security: "tls", username: "u", from_address: "a@b.example" })).statusCode).toBe(403);
    expect((await api("GET", `${B()}/connectors/youtube/config`, admin.token)).json().error.code).toBe("policy.unknown_provider");
  });
});
