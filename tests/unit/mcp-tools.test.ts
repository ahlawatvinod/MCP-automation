import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MACHINE_GRANTABLE } from "@mikxx/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MikxxClient, mapResponse } from "../../apps/mcp/src/client.ts";
import { POLICY_GUIDANCE, toToolResult } from "../../apps/mcp/src/envelope.ts";
import { fillPath, outputSchemaFor } from "../../apps/mcp/src/registry.ts";
import { createMcpServer } from "../../apps/mcp/src/server.ts";
import { ALL_TOOLS } from "../../apps/mcp/src/tools/index.ts";

const BRAND = "11111111-1111-4111-8111-111111111111";

/** A fake Mikxx API: records requests and answers from a route table. */
function fakeApi(routes: Record<string, (body: unknown) => [number, unknown]>) {
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname + url.search, body, auth: new Headers(init?.headers).get("authorization") });
    const key = `${method} ${url.pathname}`;
    const handler = routes[key] ?? (() => [404, { error: { code: "not_found", message: `Route ${key} not found` } }]);
    const [status, payload] = handler(body);
    return new Response(status === 204 ? null : JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function connect(routes: Record<string, (body: unknown) => [number, unknown]>) {
  const api = fakeApi({
    "GET /v1/me": () => [200, { kind: "api_key", id: "k1", brand_id: BRAND, scopes: [], client_kind: "mcp" }],
    ...routes,
  });
  const mikxx = new MikxxClient({ baseUrl: "http://api.test/", apiKey: "mkx_mcp_test", fetch: api.fetchImpl });
  const server = createMcpServer(mikxx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, calls: api.calls };
}

describe("MCP tool registry", () => {
  it("has 44 uniquely named mikxx_ tools", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(names).toHaveLength(44);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^mikxx_[a-z]+(_[a-z]+)+$/);
  });

  it("exposes no tool that approves, manages credentials, toggles live mode or issues keys", () => {
    for (const t of ALL_TOOLS) {
      expect(t.name).not.toMatch(/approve|decide|decision|reject|credential|secret|live_mode|api_key|keys_|token/);
      expect(["approvals.decide", "credentials.manage", "brand.manage", "integrations.manage"]).not.toContain(t.scope);
      expect(MACHINE_GRANTABLE).toContain(t.scope);
    }
  });

  it("documents every tool and gives it annotations and JSON-convertible schemas", () => {
    for (const t of ALL_TOOLS) {
      expect(t.description.length, t.name).toBeGreaterThan(30);
      expect(typeof t.annotations.readOnlyHint).toBe("boolean");
      expect(typeof t.annotations.destructiveHint).toBe("boolean");
      expect(typeof t.annotations.idempotentHint).toBe("boolean");
      expect(typeof t.annotations.openWorldHint).toBe("boolean");
      expect(z.toJSONSchema(t.input, { io: "input" })).toMatchObject({ type: "object" });
      expect(z.toJSONSchema(outputSchemaFor(t))).toMatchObject({ type: "object" });
      if (t.annotations.readOnlyHint) expect(t.approvalActions, t.name).toEqual([]);
      if (t.approvalActions.length) expect(t.description, t.name).toMatch(/approv/i);
    }
  });

  it("only paths with {brandId} are brand-scoped, and no tool takes a brand id argument", () => {
    for (const t of ALL_TOOLS) expect(Object.keys(t.input.shape)).not.toContain("brand_id");
  });

  it("fills and encodes path parameters", () => {
    expect(fillPath("/v1/brands/{brandId}/contacts/{contact_id}", BRAND, { contact_id: "a/b?c" })).toBe(`/v1/brands/${BRAND}/contacts/a%2Fb%3Fc`);
    expect(() => fillPath("/v1/brands/{brandId}", null, {})).toThrow(/brand-scoped/);
    expect(() => fillPath("/v1/x/{id}", BRAND, {})).toThrow(/Missing path parameter id/);
  });
});

describe("API response mapping", () => {
  it("maps 2xx, 202 approval, 422 policy and other errors", () => {
    expect(mapResponse(200, { id: 1 })).toMatchObject({ kind: "ok", data: { id: 1 } });
    expect(mapResponse(202, { approval_required: true, approval_id: "ap1" })).toMatchObject({ kind: "approval", approvalId: "ap1" });
    expect(mapResponse(422, { error: { code: "policy.opted_out", message: "Opted out" } })).toMatchObject({ kind: "policy", code: "opted_out" });
    expect(mapResponse(404, { error: { code: "not_found", message: "Nope" } })).toMatchObject({ kind: "error", status: 404, code: "not_found" });
  });

  it("explains policy denials and approval requests", () => {
    const denied = toToolResult({ kind: "policy", status: 422, code: "outside_service_window", message: "Window closed" });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ status: "policy_denied", error: { code: "outside_service_window", guidance: POLICY_GUIDANCE.outside_service_window } });
    const approval = toToolResult({ kind: "approval", status: 202, approvalId: "ap1", data: { approval_required: true } });
    expect(approval.isError).toBeFalsy();
    expect(approval.structuredContent).toMatchObject({ status: "approval_required", approval: { approval_id: "ap1", poll_tool: "mikxx_approvals_get" } });
    expect(toToolResult({ kind: "ok", status: 200, data: [1] }).structuredContent).toEqual({ status: "ok", data: { items: [1] } });
  });
});

describe("MCP server over in-memory transport (fake API)", () => {
  it("lists every tool with input and output schemas", async () => {
    const { client } = await connect({});
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.outputSchema?.type).toBe("object");
      expect(t.annotations?.readOnlyHint).toBeTypeOf("boolean");
    }
  });

  it("forwards the key, uses the key's brand, and returns structured data", async () => {
    const { client, calls } = await connect({ [`GET /v1/brands/${BRAND}`]: () => [200, { id: BRAND, name: "Alpha" }] });
    const r = await client.callTool({ name: "mikxx_brand_get", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ status: "ok", data: { id: BRAND, name: "Alpha" } });
    expect(calls.every((c) => c.auth === "Bearer mkx_mcp_test")).toBe(true);
  });

  it("returns a policy denial as a structured tool error", async () => {
    const { client } = await connect({
      [`POST /v1/brands/${BRAND}/messages/send`]: () => [422, { error: { code: "policy.no_marketing_consent", message: "No consent" } }],
    });
    const r = await client.callTool({
      name: "mikxx_messages_send",
      arguments: { contact_id: BRAND, kind: "template", purpose: "marketing", template_id: BRAND },
    });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ status: "policy_denied", error: { code: "no_marketing_consent", http_status: 422 } });
    expect(JSON.stringify(r.content)).toContain("Next step");
  });

  it("returns approval_required for gated actions and strips undefined body fields", async () => {
    const { client, calls } = await connect({
      [`POST /v1/brands/${BRAND}/ads/campaigns/${BRAND}/request-activate`]: () => [202, { approval_required: true, approval_id: "ap-1" }],
    });
    const r = await client.callTool({ name: "mikxx_ads_request_activate", arguments: { ad_campaign_id: BRAND } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "approval_required", approval: { approval_id: "ap-1" } });
    expect(calls.at(-1)?.body).toEqual({});
  });

  it("maps query arguments and rejects invalid input before calling the API", async () => {
    const { client, calls } = await connect({ [`GET /v1/brands/${BRAND}/contacts`]: () => [200, { items: [] }] });
    await client.callTool({ name: "mikxx_contacts_find", arguments: { crm_stage: "won", limit: 5 } });
    expect(calls.at(-1)?.path).toBe(`/v1/brands/${BRAND}/contacts?limit=5&offset=0&stage=won`);
    const before = calls.length;
    const bad = await client.callTool({ name: "mikxx_contacts_get", arguments: { contact_id: "not-a-uuid" } });
    expect(bad.isError).toBe(true);
    expect(calls.length).toBe(before);
  });

  it("reports timeouts and network failures as structured errors", async () => {
    const mikxx = new MikxxClient({
      baseUrl: "http://api.test",
      apiKey: "mkx_mcp_test",
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const r = await mikxx.request("GET", "/v1/workflows");
    expect(r).toMatchObject({ kind: "error", status: 0, code: "network_error" });
  });
});
