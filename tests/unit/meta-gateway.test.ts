/**
 * CONTRACT TESTS for the Meta Graph gateway.
 *
 * These run against a local node:http server that imitates Graph API responses and error
 * bodies as documented by Meta. They prove the client builds the right requests and handles
 * errors, retries and pagination. They do NOT prove that Meta accepts our calls: no request
 * here reaches graph.facebook.com, and no Meta integration is verified live by this file.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphApiError, GraphMetaGateway } from "../../apps/api/src/integrations/meta/gateway.ts";

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | undefined;
  body: unknown;
}
type Handler = (req: Seen, res: ServerResponse) => void;

let server: Server;
let base: string;
let seen: Seen[] = [];
let handlers: Handler[] = [];
const TOKEN = "EAAG-contract-test-token-do-not-leak";

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
const graphError = (code: number, message: string, extra: Record<string, unknown> = {}) => ({ error: { message, type: "OAuthException", code, fbtrace_id: "AbCdEf", ...extra } });

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const u = new URL(req.url!, "http://local");
      const s: Seen = { method: req.method!, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization, body: data ? JSON.parse(data) : undefined };
      seen.push(s);
      const h = handlers.shift();
      if (!h) return reply(res, 500, graphError(1, "no handler scripted"));
      h(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  seen = [];
  handlers = [];
});

const sleeps: number[] = [];
function gateway(maxRetries = 3) {
  return new GraphMetaGateway({ baseUrl: base, version: "v24.0", maxRetries, baseDelayMs: 10, sleep: async (ms) => void sleeps.push(ms) });
}
const creds = { accessToken: TOKEN };

describe("Meta gateway contract (local mock Graph server)", () => {
  it("sends a WhatsApp text: versioned path, bearer token, E.164 without +", async () => {
    handlers.push((_s, res) => reply(res, 200, { messaging_product: "whatsapp", contacts: [{ input: "919800000001", wa_id: "919800000001" }], messages: [{ id: "wamid.HBgM" }] }));
    const r = await gateway().sendWhatsApp(creds, { phoneNumberId: "1234567890", to: "+919800000001", message: { type: "text", text: "Hello" } });
    expect(r).toEqual({ messageId: "wamid.HBgM" });
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/v24.0/1234567890/messages",
      auth: `Bearer ${TOKEN}`,
      body: { messaging_product: "whatsapp", recipient_type: "individual", to: "919800000001", type: "text", text: { body: "Hello", preview_url: false } },
    });
  });

  it("sends a template with language code and components", async () => {
    handlers.push((_s, res) => reply(res, 200, { messages: [{ id: "wamid.T" }] }));
    const components = [{ type: "body", parameters: [{ type: "text", text: "A123" }] }];
    await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "template", name: "order_update", language: "en_US", components } });
    expect(seen[0]!.body).toMatchObject({ type: "template", template: { name: "order_update", language: { code: "en_US" }, components } });
  });

  it("sends image, video and document messages by link in the Cloud API shape", async () => {
    for (let i = 0; i < 3; i++) handlers.push((_s, res) => reply(res, 200, { messages: [{ id: `wamid.M${i}` }] }));
    await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "image", link: "https://e.example/a.jpg", caption: "Hi" } });
    await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "video", link: "https://e.example/v.mp4" } });
    await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "document", link: "https://e.example/d.pdf", caption: "Invoice", filename: "d.pdf" } });
    expect(seen.map((x) => x.body)).toEqual([
      expect.objectContaining({ type: "image", image: { link: "https://e.example/a.jpg", caption: "Hi" } }),
      expect.objectContaining({ type: "video", video: { link: "https://e.example/v.mp4" } }),
      expect.objectContaining({ type: "document", document: { link: "https://e.example/d.pdf", caption: "Invoice", filename: "d.pdf" } }),
    ]);
  });

  it("retries a rate-limited send, honouring Retry-After, then succeeds", async () => {
    sleeps.length = 0;
    handlers.push((_s, res) => reply(res, 429, graphError(80007, "Rate limit hit"), { "retry-after": "2" }));
    handlers.push((_s, res) => reply(res, 200, { messages: [{ id: "wamid.R" }] }));
    const r = await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "text", text: "x" } });
    expect(r.messageId).toBe("wamid.R");
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it("does NOT retry a send after a 5xx (outcome unknown: no duplicate messages)", async () => {
    handlers.push((_s, res) => reply(res, 500, graphError(2, "Service temporarily unavailable", { is_transient: true })));
    const err = await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "text", text: "x" } }).catch((e) => e);
    expect(err).toBeInstanceOf(GraphApiError);
    expect(err).toMatchObject({ httpStatus: 500, kind: "server", retryable: false });
    expect(seen).toHaveLength(1);
  });

  it("retries 5xx with exponential backoff on reads, then gives up as retryable", async () => {
    sleeps.length = 0;
    for (let i = 0; i < 3; i++) handlers.push((_s, res) => reply(res, 503, graphError(2, "Temporarily unavailable", { is_transient: true })));
    const err = await gateway(2).whoAmI(creds).catch((e) => e);
    expect(err).toMatchObject({ kind: "server", retryable: true, httpStatus: 503 });
    expect(seen).toHaveLength(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it.each([
    [401, 190, "auth", "Error validating access token"],
    [403, 200, "permission", "Permissions error"],
    [400, 131047, "policy", "Re-engagement message"],
    [400, 368, "policy", "Temporarily blocked for policies violations"],
    [400, 100, "invalid_request", "Invalid parameter"],
  ])("maps HTTP %i / Graph code %i to a permanent %s error", async (status, code, kind, message) => {
    handlers.push((_s, res) => reply(res, status, graphError(code, message, { error_subcode: 2494010 })));
    const err = await gateway().sendWhatsApp(creds, { phoneNumberId: "1", to: "+919800000001", message: { type: "text", text: "x" } }).catch((e) => e);
    expect(err).toMatchObject({ kind, retryable: false, graphCode: code, graphSubcode: 2494010, fbtraceId: "AbCdEf" });
    expect(seen).toHaveLength(1);
  });

  it("never puts the access token in error messages", async () => {
    handlers.push((_s, res) => reply(res, 401, graphError(190, "Invalid OAuth access token")));
    const err = (await gateway().whoAmI(creds).catch((e) => e)) as GraphApiError;
    expect(err.message).not.toContain(TOKEN);
    expect(JSON.stringify({ ...err, message: err.message, stack: err.stack })).not.toContain(TOKEN);
  });

  it("reports an unreachable host as a network error without the token", async () => {
    const g = new GraphMetaGateway({ baseUrl: "http://127.0.0.1:1", version: "v24.0", maxRetries: 1, baseDelayMs: 1, sleep: async () => {} });
    const err = (await g.whoAmI(creds).catch((e) => e)) as GraphApiError;
    expect(err).toMatchObject({ kind: "network", retryable: true });
    expect(err.message).not.toContain(TOKEN);
  });

  it("pages through message templates", async () => {
    handlers.push((s, res) => {
      expect(s.query).toMatchObject({ limit: "100" });
      reply(res, 200, { data: [{ id: "1", name: "a", language: "en", category: "UTILITY", status: "APPROVED", components: [] }], paging: { cursors: { after: "CUR1" }, next: `${base}/next` } });
    });
    handlers.push((s, res) => {
      expect(s.query.after).toBe("CUR1");
      reply(res, 200, { data: [{ id: "2", name: "b", language: "hi", category: "MARKETING", status: "REJECTED", components: [] }], paging: { cursors: { after: "CUR2" } } });
    });
    const list = await gateway().listTemplates(creds, "WABA1");
    expect(list.map((t) => t.name)).toEqual(["a", "b"]);
    expect(seen.map((s) => s.path)).toEqual(["/v24.0/WABA1/message_templates", "/v24.0/WABA1/message_templates"]);
  });

  it("submits a template for review", async () => {
    handlers.push((_s, res) => reply(res, 200, { id: "594425479261596", status: "PENDING", category: "UTILITY" }));
    const r = await gateway().submitTemplate(creds, "WABA1", { name: "order_update", language: "en", category: "UTILITY", components: [{ type: "BODY", text: "Hi" }] });
    expect(r).toEqual({ id: "594425479261596", status: "PENDING" });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/v24.0/WABA1/message_templates", body: { name: "order_update", category: "UTILITY" } });
  });

  it("always creates ad campaigns PAUSED, with the act_ prefix and budget in minor units", async () => {
    handlers.push((_s, res) => reply(res, 200, { id: "120200000" }));
    await gateway().createPausedAdCampaign(creds, "998877", { name: "Diwali", objective: "OUTCOME_LEADS", dailyBudgetMinor: 50000 });
    expect(seen[0]).toMatchObject({ path: "/v24.0/act_998877/campaigns", body: { status: "PAUSED", daily_budget: "50000", objective: "OUTCOME_LEADS" } });
  });

  it("publishes an Instagram image in two steps (container, then publish)", async () => {
    handlers.push((_s, res) => reply(res, 200, { id: "CONTAINER1" }));
    handlers.push((_s, res) => reply(res, 200, { id: "IGMEDIA1" }));
    const r = await gateway().publishInstagramImage(creds, "IG1", { imageUrl: "https://cdn.example/x.jpg", caption: "Hi" });
    expect(r).toEqual({ id: "IGMEDIA1" });
    expect(seen.map((s) => s.path)).toEqual(["/v24.0/IG1/media", "/v24.0/IG1/media_publish"]);
    expect(seen[1]!.body).toEqual({ creation_id: "CONTAINER1" });
  });

  it("reads a lead with the field list", async () => {
    handlers.push((_s, res) => reply(res, 200, { id: "L1", created_time: "2026-12-01T10:00:00+0000", field_data: [{ name: "phone_number", values: ["+919800000001"] }] }));
    const lead = await gateway().getLead(creds, "L1");
    expect(lead.field_data[0]!.values).toEqual(["+919800000001"]);
    expect(seen[0]!.query.fields).toContain("field_data");
  });
});
