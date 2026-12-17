import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../../apps/mcp/src/http.ts";
import { ALL_TOOLS } from "../../apps/mcp/src/tools/index.ts";
import { addMember, bearer, createBrand, createUser, startHarness, type Harness } from "./harness.ts";

/**
 * Claude web connector compatibility, over real HTTP: the API (authorization server) and the
 * MCP server each listen on a real port, and the test walks the sequence claude.ai follows
 * (claude.com/docs/connectors/building/authentication). Assertion names cite the rule checked.
 * What this cannot prove: reachability from Anthropic's egress (public HTTPS on 443, IPv4 A
 * record, certificate) and claude.ai's own UI; that needs the live test in docs/CLAUDE-CONNECTOR.md.
 */
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CACHE_MS = 300;

let h: Harness;
let apiUrl: string;
let mcpBase: string;
let RESOURCE: string;
let mcp: Server;
let brandA: string;
let staticKey: string;
let person: Awaited<ReturnType<typeof createUser>>;

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const jsonOf = async (r: Response): Promise<any> => r.json();
const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const INIT = rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "0.1.0" } });

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function parseChallenge(header: string | null): Record<string, string> {
  expect(header).toMatch(/^Bearer /);
  return Object.fromEntries([...header!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
}

const postMcp = (token: string | null, body = INIT, path = "/mcp") =>
  fetch(`${mcpBase}${path}`, { method: "POST", headers: { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });

/** Claude's OAuth sequence, from the 401 challenge to tokens. Returns everything a later step needs. */
async function claudeSignIn(resource: string) {
  // 1. Unauthenticated MCP request → 401 + resource_metadata.
  const first = await postMcp(null);
  const ch = parseChallenge(first.headers.get("www-authenticate"));
  // 2. Protected resource metadata → first authorization server.
  const prm = await jsonOf(await fetch(ch.resource_metadata!));
  const issuer = prm.authorization_servers[0] as string;
  // 3. Authorization server metadata.
  const as = await jsonOf(await fetch(`${issuer}/.well-known/oauth-authorization-server`));
  // 4. Dynamic client registration with claude.ai's callback.
  const reg = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const client = await jsonOf(reg);
  // 5. Authorization request: PKCE S256 + resource + every scope from the challenge + offline_access.
  const { verifier, challenge } = pkce();
  const state = randomBytes(8).toString("hex");
  const auth = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code", client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: "S256",
    state, resource, scope: `${ch.scope} offline_access`,
  })) auth.searchParams.set(k, v);
  const toConsent = await fetch(auth, { redirect: "manual" });
  expect(toConsent.status).toBe(302);
  const requestId = new URL(toConsent.headers.get("location")!).searchParams.get("request")!;
  // 6. The person signs in to the dashboard and approves one brand.
  const view = await jsonOf(await fetch(`${apiUrl}/v1/oauth/requests/${requestId}`, { headers: bearer(person.token) }));
  const brand = view.brands.find((b: { brand_id: string }) => b.brand_id === brandA);
  const approved = await fetch(`${apiUrl}/v1/oauth/requests/${requestId}/approve`, {
    method: "POST",
    headers: { ...bearer(person.token), "content-type": "application/json" },
    body: JSON.stringify({ brand_id: brandA, scopes: brand.grantable }),
  });
  expect(approved.status).toBe(200);
  const callback = new URL((await jsonOf(approved)).redirect_to);
  // 7. Code for tokens (form-urlencoded, public client).
  const tokenRes = await fetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code")!, redirect_uri: CLAUDE_CALLBACK, code_verifier: verifier, client_id: client.client_id, resource }),
  });
  return { first, ch, prm, issuer, as, client, state, callback, tokenRes, tokens: tokenRes.ok ? await jsonOf(tokenRes.clone()) : null, brand };
}

async function mcpClient(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${mcpBase}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "claude-ai", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

beforeAll(async () => {
  h = await startHarness();
  apiUrl = await h.app.listen({ port: 0, host: "127.0.0.1" });
  const port = await freePort();
  mcpBase = `http://127.0.0.1:${port}`;
  RESOURCE = `${mcpBase}/mcp`;
  // The API is the issuer at its real address; tokens are bound to the MCP server's URL.
  h.deps.config.PUBLIC_BASE_URL = apiUrl;
  h.deps.config.MCP_PUBLIC_URL = RESOURCE;
  h.deps.config.DASHBOARD_URL = "https://automation.mikxx.test";
  mcp = createHttpServer({ apiUrl, publicUrl: RESOURCE, keyCacheMs: CACHE_MS });
  await new Promise<void>((r) => mcp.listen(port, "127.0.0.1", r));

  brandA = await createBrand(h, "mikxx");
  const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
  person = await createUser(h, "marketer@mikxx.test");
  await addMember(h, person.id, brandA, "marketer");
  const k = await h.app.inject({ method: "POST", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token), payload: { name: "Claude", client_kind: "mcp", scopes: ["brand.read", "contacts.read"] } });
  staticKey = k.json().key;
});

afterAll(async () => {
  await new Promise<void>((r) => mcp?.close(() => r()));
  await h?.close();
});

describe("Claude static API key mode (Authorization: Bearer header)", () => {
  it("initialize and tools/list succeed with Authorization: Bearer mkx_mcp_...", async () => {
    const init = await postMcp(staticKey);
    expect(init.status).toBe(200);
    expect((await jsonOf(init)).result.serverInfo.name).toBe("mikxx");
    const list = await postMcp(staticKey, rpc(2, "tools/list"));
    expect((await jsonOf(list)).result.tools).toHaveLength(ALL_TOOLS.length);
  });

  it("a missing credential gets HTTP 401 (never 200 with an error) and a WWW-Authenticate challenge with resource_metadata and scope", async () => {
    const r = await postMcp(null);
    expect(r.status).toBe(401);
    const ch = parseChallenge(r.headers.get("www-authenticate"));
    expect(ch.resource_metadata).toBe(`${mcpBase}/.well-known/oauth-protected-resource`);
    expect(ch.scope!.split(" ")).toContain("contacts.read");
    expect(ch.error).toBeUndefined();
  });

  it("an invalid credential gets 401 with error=invalid_token", async () => {
    const r = await postMcp("mkx_mcp_not_a_key");
    expect(r.status).toBe(401);
    expect(parseChallenge(r.headers.get("www-authenticate")).error).toBe("invalid_token");
  });

  it("credentials are never accepted in the query string", async () => {
    for (const q of [`api_key=${staticKey}`, `access_token=${staticKey}`, `key=${staticKey}`]) {
      const r = await fetch(`${mcpBase}/mcp?${q}`, { method: "POST", headers: MCP_HEADERS, body: INIT });
      expect(r.status, q).toBe(400);
    }
    // Even alongside a valid header.
    expect((await postMcp(staticKey, INIT, `/mcp?token=${staticKey}`)).status).toBe(400);
  });

  it("GET /mcp → 405 (stateless Streamable HTTP, no standalone SSE stream)", async () => {
    expect((await fetch(`${mcpBase}/mcp`, { headers: bearer(staticKey) })).status).toBe(405);
  });
});

describe("Claude OAuth mode (authorization code + PKCE, DCR, RFC 9728 / 8414 / 8707)", () => {
  let flow: Awaited<ReturnType<typeof claudeSignIn>>;

  beforeAll(async () => {
    flow = await claudeSignIn(RESOURCE);
  });

  it("PRM (RFC 9728): resource equals the MCP URL exactly, incl. path; first authorization server is the issuer; also at /.well-known/oauth-protected-resource/mcp", async () => {
    expect(flow.first.status).toBe(401);
    expect(flow.prm).toMatchObject({ resource: RESOURCE, authorization_servers: [apiUrl], bearer_methods_supported: ["header"] });
    expect(flow.prm.scopes_supported).toContain("contacts.read");
    expect(flow.prm.scopes_supported).not.toContain("approvals.decide");
    const alt = await jsonOf(await fetch(`${mcpBase}/.well-known/oauth-protected-resource/mcp`));
    expect(alt).toEqual(flow.prm);
  });

  it("AS metadata (RFC 8414): issuer matches, code_challenge_methods_supported [S256], registration_endpoint present, offline_access listed", async () => {
    expect(flow.as.issuer).toBe(apiUrl);
    expect(flow.as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(flow.as.registration_endpoint).toBe(`${apiUrl}/oauth/register`);
    expect(flow.as.scopes_supported).toContain("offline_access");
    const oidc = await jsonOf(await fetch(`${apiUrl}/.well-known/openid-configuration`));
    expect(oidc.token_endpoint).toBe(flow.as.token_endpoint);
  });

  it("DCR (RFC 7591) accepts https://claude.ai/api/mcp/auth_callback as a public client", () => {
    expect(flow.client).toMatchObject({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" });
    expect(flow.client.client_id).toMatch(/^mkc_/);
  });

  it("the callback carries code, the original state and iss; the consent shows only the role's grantable scopes", () => {
    expect(flow.callback.origin + flow.callback.pathname).toBe(CLAUDE_CALLBACK);
    expect(flow.callback.searchParams.get("state")).toBe(flow.state);
    expect(flow.callback.searchParams.get("iss")).toBe(apiUrl);
    expect(flow.brand.grantable).toContain("contacts.write");
    expect(flow.brand.grantable).not.toContain("brand.manage");
    expect(flow.brand.grantable).not.toContain("approvals.decide");
  });

  it("token endpoint accepts application/x-www-form-urlencoded, answers no-store with access + rotating refresh token", () => {
    expect(flow.tokenRes.status).toBe(200);
    expect(flow.tokenRes.headers.get("cache-control")).toBe("no-store");
    expect(flow.tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(flow.tokens.access_token).toMatch(/^mko_at_/);
    expect(flow.tokens.refresh_token).toMatch(/^mko_rt_/);
  });

  it("with the token: initialize, tools/list and a read-only tools/call work, scoped to the approved brand", async () => {
    const client = await mcpClient(flow.tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(ALL_TOOLS.length);
    const brand = await client.callTool({ name: "mikxx_brand_get", arguments: {} });
    expect(brand.isError).toBeFalsy();
    expect(brand.structuredContent).toMatchObject({ status: "ok", data: { id: brandA } });
    await client.close();
  });

  it("refresh (Claude refreshes on 401 and before expiry) returns a new pair that works on the MCP server", async () => {
    const r = await fetch(flow.as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: flow.tokens.refresh_token, client_id: flow.client.client_id, resource: RESOURCE }),
    });
    expect(r.status).toBe(200);
    const next = await jsonOf(r);
    expect(next.refresh_token).not.toBe(flow.tokens.refresh_token);
    expect((await postMcp(next.access_token)).status).toBe(200);
    flow.tokens = next;
  });

  it("audience binding (RFC 8707): a token issued for another resource is rejected by the MCP server", async () => {
    const OTHER = "https://other-mcp.example/mcp";
    h.deps.config.MCP_PUBLIC_URL = OTHER;
    let other: Awaited<ReturnType<typeof claudeSignIn>>;
    try {
      other = await claudeSignIn(OTHER);
    } finally {
      h.deps.config.MCP_PUBLIC_URL = RESOURCE;
    }
    expect(other.tokenRes.status).toBe(200);
    // Valid at the API, but not for this MCP server.
    const me = await jsonOf(await fetch(`${apiUrl}/v1/me`, { headers: bearer(other.tokens.access_token) }));
    expect(me.resource).toBe(OTHER);
    const r = await postMcp(other.tokens.access_token);
    expect(r.status).toBe(401);
    expect(parseChallenge(r.headers.get("www-authenticate")).error).toBe("invalid_token");
  });

  it("revocation (RFC 7009) takes effect at the MCP server within the principal cache window", async () => {
    expect((await postMcp(flow.tokens.access_token)).status).toBe(200);
    const rev = await fetch(flow.as.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: flow.tokens.refresh_token, client_id: flow.client.client_id }),
    });
    expect(rev.status).toBe(200);
    await new Promise((r) => setTimeout(r, CACHE_MS + 100));
    const after = await postMcp(flow.tokens.access_token);
    expect(after.status).toBe(401);
    expect(parseChallenge(after.headers.get("www-authenticate")).error).toBe("invalid_token");
  });
});
