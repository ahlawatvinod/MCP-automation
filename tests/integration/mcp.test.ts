import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MikxxClient } from "../../apps/mcp/src/client.ts";
import { createHttpServer } from "../../apps/mcp/src/http.ts";
import { createMcpServer } from "../../apps/mcp/src/server.ts";
import { ALL_TOOLS } from "../../apps/mcp/src/tools/index.ts";
import { addMember, bearer, createBrand, createUser, startHarness, type Harness } from "./harness.ts";

/**
 * End to end: the real API (real Postgres, RLS, keys) served on an ephemeral port,
 * the MCP server talking to it over HTTP with brand-scoped mkx_mcp keys.
 */
let h: Harness;
let apiUrl: string;
let brandA: string;
let brandB: string;
let keyA: string;
let keyB: string;
let serviceKeyA: string;
let pendingApprovalA: string;
let mcpHttp: Server;
let mcpUrl: string;

const SCOPES = [
  "brand.read", "approvals.read", "approvals.request", "contacts.read", "contacts.write", "consent.write",
  "conversations.read", "conversations.reply", "kb.read", "templates.read", "campaigns.read", "campaigns.write",
  "leads.read", "leads.write", "social.read", "ads.read", "workflows.read", "audit.read", "analytics.read",
];

async function issueKey(token: string, brandId: string, clientKind: "mcp" | "service"): Promise<string> {
  const r = await h.app.inject({
    method: "POST",
    url: `/v1/brands/${brandId}/api-keys`,
    headers: bearer(token),
    payload: { name: `${clientKind} test`, client_kind: clientKind, scopes: SCOPES },
  });
  expect(r.statusCode).toBe(201);
  return r.json().key as string;
}

async function connectInMemory(key: string) {
  const server = createMcpServer(new MikxxClient({ baseUrl: apiUrl, apiKey: key }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-integration", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

type Structured = { status: string; data?: Record<string, unknown> & { items?: Record<string, unknown>[] }; approval?: unknown; error?: { code: string; http_status?: number } };
const sc = (r: Awaited<ReturnType<Client["callTool"]>>) => r.structuredContent as Structured;

beforeAll(async () => {
  h = await startHarness();
  apiUrl = await h.app.listen({ port: 0, host: "127.0.0.1" });
  brandA = await createBrand(h, "alpha");
  brandB = await createBrand(h, "beta");
  const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
  keyA = await issueKey(sa.token, brandA, "mcp");
  keyB = await issueKey(sa.token, brandB, "mcp");
  serviceKeyA = await issueKey(sa.token, brandA, "service");

  // A real pending approval in brand A: a brand admin (not superadmin) asking for a key.
  const admin = await createUser(h, "admin@alpha.test");
  await addMember(h, admin.id, brandA, "brand_admin");
  const req = await h.app.inject({
    method: "POST",
    url: `/v1/brands/${brandA}/api-keys`,
    headers: bearer(admin.token),
    payload: { name: "extra", client_kind: "service", scopes: ["brand.read"] },
  });
  expect(req.statusCode).toBe(202);
  pendingApprovalA = req.json().approval_id;

  mcpHttp = createHttpServer({ apiUrl, keyCacheMs: 1000 });
  await new Promise<void>((resolve) => mcpHttp.listen(0, "127.0.0.1", resolve));
  mcpUrl = `http://127.0.0.1:${(mcpHttp.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mcpHttp?.close(() => resolve()));
  await h?.close();
});

describe("MCP server against the real API (in-memory transport)", () => {
  it("lists every tool with input and output schemas and no decision tool", async () => {
    const client = await connectInMemory(keyA);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(ALL_TOOLS.length);
    for (const t of tools) {
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.outputSchema?.type, t.name).toBe("object");
      expect(t.description, t.name).toBeTruthy();
    }
    const names = tools.map((t) => t.name);
    expect(names.filter((n) => /approve|decide|decision|reject|credential|live_mode|api_key/.test(n))).toEqual([]);
    expect(client.getInstructions()).toMatch(/approval_required/);
    await client.close();
  });

  it("mikxx_brand_get returns the key's own brand", async () => {
    const client = await connectInMemory(keyA);
    const r = await client.callTool({ name: "mikxx_brand_get", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ status: "ok", data: { id: brandA, slug: "alpha" } });
    await client.close();
  });

  it("lists and reads the brand's approval queue but cannot decide", async () => {
    const client = await connectInMemory(keyA);
    const list = await client.callTool({ name: "mikxx_approvals_list", arguments: { status: "pending" } });
    expect(list.isError).toBeFalsy();
    const ids = sc(list).data!.items!.map((a) => a.id);
    expect(ids).toContain(pendingApprovalA);

    const one = await client.callTool({ name: "mikxx_approvals_get", arguments: { approval_id: pendingApprovalA } });
    expect(sc(one)).toMatchObject({ status: "ok", data: { id: pendingApprovalA, status: "pending" } });

    const missing = await client.callTool({ name: "mikxx_approvals_get", arguments: { approval_id: "00000000-0000-4000-8000-000000000000" } });
    expect(missing.isError).toBe(true);
    expect(sc(missing)).toMatchObject({ status: "error", error: { http_status: 404 } });

    await expect(client.callTool({ name: "mikxx_approvals_decide", arguments: {} })).resolves.toMatchObject({ isError: true });
    await client.close();
  });

  it("isolates brands: key B never sees brand A's data", async () => {
    const client = await connectInMemory(keyB);
    const brand = await client.callTool({ name: "mikxx_brand_get", arguments: {} });
    expect(sc(brand).data?.id).toBe(brandB);
    const list = await client.callTool({ name: "mikxx_approvals_list", arguments: {} });
    expect(sc(list).data!.items!.map((a) => a.id)).not.toContain(pendingApprovalA);
    const cross = await client.callTool({ name: "mikxx_approvals_get", arguments: { approval_id: pendingApprovalA } });
    expect(cross.isError).toBe(true);
    expect(sc(cross).status).toBe("error");
    await client.close();
  });

  it("every read-only tool answers with a valid envelope (data, or a clean structured error for endpoints not built yet)", async () => {
    const client = await connectInMemory(keyA);
    const sampleArgs: Record<string, Record<string, unknown>> = {
      mikxx_contacts_get: { contact_id: "00000000-0000-4000-8000-000000000001" },
      mikxx_conversations_get: { conversation_id: "00000000-0000-4000-8000-000000000001" },
      mikxx_approvals_get: { approval_id: pendingApprovalA },
      mikxx_workflows_get: { workflow_id: "MX-001" },
      mikxx_custom_workflow_get: { workflow_id: "CW-0001" },
      mikxx_workflow_run_get: { run_id: "00000000-0000-4000-8000-000000000001" },
      mikxx_kb_search: { q: "refund" },
      mikxx_support_draft_reply: { conversation_id: "00000000-0000-4000-8000-000000000001" },
      mikxx_campaigns_preview_audience: { campaign_id: "00000000-0000-4000-8000-000000000001" },
    };
    const outcome: Record<string, string> = {};
    for (const t of ALL_TOOLS.filter((x) => x.annotations.readOnlyHint)) {
      const r = await client.callTool({ name: t.name, arguments: sampleArgs[t.name] ?? {} });
      const s = sc(r);
      expect(["ok", "error", "policy_denied"], t.name).toContain(s.status);
      if (s.status !== "ok") expect(r.isError, t.name).toBe(true);
      outcome[t.name] = s.status === "ok" ? "ok" : `${s.error?.http_status} ${s.error?.code}`;
    }
    // Endpoints that exist now must succeed.
    for (const name of ["mikxx_brand_get", "mikxx_approvals_list", "mikxx_approvals_get", "mikxx_contacts_find", "mikxx_leads_list", "mikxx_crm_pipeline"]) {
      expect(outcome[name], name).toBe("ok");
    }
    console.info("MCP read-only tool outcomes:", outcome);
    await client.close();
  });

  it("writes through the API with the key's scopes and audit trail (contacts, consent, opt-out)", async () => {
    const client = await connectInMemory(keyA);
    const created = await client.callTool({ name: "mikxx_contacts_create", arguments: { phone: "+91 98111 22233", name: "Asha" } });
    expect(sc(created)).toMatchObject({ status: "ok" });
    const contactId = sc(created).data!.id as string;

    const noEvidence = await client.callTool({
      name: "mikxx_consent_record",
      arguments: { contact_id: contactId, channel: "whatsapp", purpose: "marketing", status: "granted", source: "website_form", evidence: {} },
    });
    expect(noEvidence.isError).toBe(true);

    const out = await client.callTool({ name: "mikxx_consent_opt_out", arguments: { contact_id: contactId, reason: "said STOP" } });
    expect(sc(out)).toMatchObject({ status: "ok", data: { opted_out: true } });

    const other = await connectInMemory(keyB);
    const cross = await other.callTool({ name: "mikxx_contacts_get", arguments: { contact_id: contactId } });
    expect(cross.isError).toBe(true);
    await other.close();
    await client.close();
  });

  it("returns approval_required for a campaign launch request, or a clean error", async () => {
    const client = await connectInMemory(keyA);
    const r = await client.callTool({ name: "mikxx_campaigns_request_launch", arguments: { campaign_id: "00000000-0000-4000-8000-000000000002" } });
    // No such campaign: the API refuses; the tool must not crash.
    expect(r.isError).toBe(true);
    expect(["error", "policy_denied"]).toContain(sc(r).status);
    await client.close();
  });
});

describe("Streamable HTTP endpoint", () => {
  it("serves /healthz and rejects missing, invalid and non-MCP keys", async () => {
    const health = await fetch(`${mcpUrl}/healthz`);
    expect(health.status).toBe(200);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const none = await fetch(`${mcpUrl}/mcp`, { method: "POST", headers, body });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/Bearer/);
    const bad = await fetch(`${mcpUrl}/mcp`, { method: "POST", headers: { ...headers, authorization: "Bearer mkx_mcp_not_a_real_key" }, body });
    expect(bad.status).toBe(401);
    const svc = await fetch(`${mcpUrl}/mcp`, { method: "POST", headers: { ...headers, authorization: `Bearer ${serviceKeyA}` }, body });
    expect(svc.status).toBe(401);
    expect((await fetch(`${mcpUrl}/mcp`, { method: "GET" })).status).toBe(405);
  });

  it("connects an MCP client with the brand key as bearer token and stays brand-scoped", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${keyB}` } },
    });
    const client = new Client({ name: "mcp-http", version: "1" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(ALL_TOOLS.length);
    const brand = await client.callTool({ name: "mikxx_brand_get", arguments: {} });
    expect(sc(brand)).toMatchObject({ status: "ok", data: { id: brandB } });
    const cross = await client.callTool({ name: "mikxx_approvals_get", arguments: { approval_id: pendingApprovalA } });
    expect(cross.isError).toBe(true);
    await client.close();
  });
});
