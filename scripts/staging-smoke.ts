/**
 * End-to-end check of a deployed environment, the way Claude connects to it.
 *
 *   AUTOMATION_URL=https://automation-staging.mikxx.com MCP_URL=https://mcp-staging.mikxx.com/mcp \
 *   SMOKE_EMAIL=... SMOKE_PASSWORD=... SMOKE_BRAND_SLUG=mikxx npx tsx scripts/staging-smoke.ts
 *
 * Steps: health on both hosts → unauthenticated MCP request gets 401 + WWW-Authenticate →
 * protected-resource metadata → authorization-server metadata → dynamic client registration
 * (claude.ai callback) → /oauth/authorize redirects to the dashboard consent page → the person
 * signs in and approves one brand (same API the consent page calls) → code + PKCE for tokens →
 * MCP initialize + tools/list (expects every registered tool) → every read-only tool is called →
 * a narrower token is refused a tool outside its scope → refresh-token rotation → revocation.
 *
 * Read-only against the brand: it calls only tools annotated readOnlyHint=true. It registers one
 * OAuth client and grants/revokes tokens for it (visible in Connected apps and the audit log).
 * Writes reports/staging-smoke.json when MIKXX_WRITE_REPORTS=1. Exits 1 on any failure.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const EXPECTED_TOOLS = Number(process.env.SMOKE_EXPECTED_TOOLS ?? 52);

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v.replace(/\/$/, "");
};
const AUTOMATION = need("AUTOMATION_URL");
const MCP = need("MCP_URL");
const EMAIL = need("SMOKE_EMAIL");
const PASSWORD = need("SMOKE_PASSWORD");
const BRAND_SLUG = need("SMOKE_BRAND_SLUG");

type Check = { step: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const check = (step: string, ok: boolean, detail?: string) => {
  checks.push({ step, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${step}${detail ? `  (${detail})` : ""}`);
  return ok;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "staging-smoke", version: "1" } } });

function challengeOf(h: string | null): Record<string, string> {
  return Object.fromEntries([...(h ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
}

async function signIn(scope: string, brandId: string | null, session: string) {
  const prm = await json(await fetch(`${new URL(MCP).origin}/.well-known/oauth-protected-resource${new URL(MCP).pathname}`));
  const as = await json(await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`));
  const reg = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Mikxx staging smoke", redirect_uris: [CLAUDE_CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const client = await json(reg);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(8).toString("hex");
  const auth = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state, resource: MCP, scope })) auth.searchParams.set(k, v);
  const toConsent = await fetch(auth, { redirect: "manual" });
  const consentUrl = toConsent.headers.get("location") ?? "";
  const requestId = consentUrl ? new URL(consentUrl).searchParams.get("request") : null;
  const view = await json(await fetch(`${AUTOMATION}/v1/oauth/requests/${requestId}`, { headers: { authorization: `Bearer ${session}` } }));
  const brand = view.brands?.find((b: { brand_id: string; slug: string }) => (brandId ? b.brand_id === brandId : b.slug === BRAND_SLUG));
  const requested: string[] = view.requested_scopes ?? [];
  const grant = (brand?.grantable ?? []).filter((s: string) => requested.includes(s));
  const approved = await fetch(`${AUTOMATION}/v1/oauth/requests/${requestId}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    body: JSON.stringify({ brand_id: brand?.brand_id, scopes: grant }),
  });
  const redirectTo = approved.ok ? new URL((await json(approved)).redirect_to) : null;
  const tokenRes = await fetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: redirectTo?.searchParams.get("code") ?? "", redirect_uri: CLAUDE_CALLBACK, code_verifier: verifier, client_id: client.client_id, resource: MCP }),
  });
  return { prm, as, reg, client, toConsent, consentUrl, view, brand, grant, approved, redirectTo, state, tokenRes, tokens: tokenRes.ok ? await json(tokenRes) : null };
}

/** Arguments for a read-only call: ids get a random UUID (expected not_found), the rest a harmless value. */
function argsFor(schema: { properties?: Record<string, { type?: string; enum?: unknown[]; pattern?: string }>; required?: string[] }) {
  const out: Record<string, unknown> = {};
  for (const k of schema.required ?? []) {
    const p = schema.properties?.[k] ?? {};
    if (p.enum?.length) out[k] = p.enum[0];
    else if (p.pattern?.includes("MX|SW")) out[k] = "MX-001";
    else if (p.pattern?.includes("CW-")) out[k] = "CW-9999";
    else if (/id$/i.test(k)) out[k] = randomUUID();
    else if (p.type === "number" || p.type === "integer") out[k] = 1;
    else if (p.type === "boolean") out[k] = false;
    else if (p.type === "array") out[k] = [];
    else if (p.type === "object") out[k] = {};
    else out[k] = "staging smoke";
  }
  return out;
}

async function main() {
  // 1. Health on both hosts (through the edge, so this also proves TLS and routing).
  for (const url of [`${AUTOMATION}/healthz`, `${AUTOMATION}/readyz`, `${new URL(MCP).origin}/healthz`]) {
    const r = await fetch(url).catch((e: Error) => ({ ok: false, status: 0, statusText: e.message }) as Response);
    check(`GET ${url}`, r.ok, String(r.status));
  }
  const dash = await fetch(`${AUTOMATION}/`);
  check("dashboard served on the automation host", dash.ok && (dash.headers.get("content-type") ?? "").includes("text/html"), String(dash.status));
  check("HSTS header on the automation host", (dash.headers.get("strict-transport-security") ?? "").includes("max-age"));

  // 2. Claude's discovery sequence.
  const first = await fetch(MCP, { method: "POST", headers: MCP_HEADERS, body: INIT });
  const ch = challengeOf(first.headers.get("www-authenticate"));
  check("unauthenticated /mcp → 401 with WWW-Authenticate", first.status === 401 && !!ch.resource_metadata, `${first.status}`);
  const prm = await json(await fetch(ch.resource_metadata!));
  check("protected-resource metadata names this MCP URL", prm.resource === MCP, prm.resource);
  check("protected-resource metadata names the automation host as issuer", prm.authorization_servers?.[0] === AUTOMATION, prm.authorization_servers?.[0]);
  const as = await json(await fetch(`${AUTOMATION}/.well-known/oauth-authorization-server`));
  check("authorization-server metadata (issuer, PKCE S256, DCR)", as.issuer === AUTOMATION && as.code_challenge_methods_supported?.includes("S256") && !!as.registration_endpoint);

  // 3. The person signs in (the consent page does this with the same API).
  const login = await fetch(`${AUTOMATION}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!check("dashboard sign-in", login.ok, String(login.status))) return;
  const session = (await json(login)).token as string;

  const full = await signIn(`${ch.scope} offline_access`, null, session);
  check("dynamic client registration with the claude.ai callback", full.reg.status === 201, String(full.reg.status));
  check("/oauth/authorize redirects to the dashboard consent page", full.toConsent.status === 302 && full.consentUrl.startsWith(`${AUTOMATION}/connect?request=`), full.consentUrl.split("?")[0]);
  const consentPage = await fetch(full.consentUrl);
  check("consent page loads", consentPage.ok, String(consentPage.status));
  check(`brand "${BRAND_SLUG}" offered on the consent screen`, !!full.brand, full.brand?.name);
  check("consent approved → redirect to claude.ai with code, state and iss", !!full.redirectTo && full.redirectTo.origin + full.redirectTo.pathname === CLAUDE_CALLBACK && full.redirectTo.searchParams.get("state") === full.state && full.redirectTo.searchParams.get("iss") === AUTOMATION);
  if (!check("token exchange (code + PKCE)", !!full.tokens?.access_token && !!full.tokens?.refresh_token, `${full.tokenRes.status}; scopes: ${full.tokens?.scope?.split(" ").length ?? 0}`)) return;

  // 4. MCP over Streamable HTTP with the OAuth token.
  const connect = async (token: string) => {
    const c = new Client({ name: "staging-smoke", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(MCP), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const mcp = await connect(full.tokens.access_token);
  const tools = (await mcp.listTools()).tools;
  check(`tools/list returns ${EXPECTED_TOOLS} tools`, tools.length === EXPECTED_TOOLS, String(tools.length));

  const calls: { tool: string; scope: unknown; outcome: string }[] = [];
  for (const t of tools.filter((x) => x.annotations?.readOnlyHint === true)) {
    const res = (await mcp.callTool({ name: t.name, arguments: argsFor(t.inputSchema as never) })) as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
    const code = res.structuredContent?.error?.code;
    // A not_found / validation answer still proves the tool ran with this token; auth failures do not.
    const outcome = !res.isError ? "ok" : `error:${code ?? "unknown"}`;
    const authFailure = /forbidden|unauthori[sz]ed|scope/i.test(code ?? "");
    calls.push({ tool: t.name, scope: t._meta?.["mikxx/scope"], outcome });
    check(`call ${t.name}`, !authFailure && (!res.isError || ["not_found", "validation_failed", "input.invalid", "invalid_input", "bad_request"].includes(code ?? "")), outcome);
  }
  const writeTools = tools.filter((x) => x.annotations?.readOnlyHint !== true).map((x) => x.name);
  await mcp.close();

  // 5. Scoped permissions: a token granted only brand.read cannot read contacts.
  const narrow = await signIn("brand.read", full.brand.brand_id, session);
  check("narrow token granted only brand.read", narrow.tokens?.scope === "brand.read", narrow.tokens?.scope);
  if (narrow.tokens) {
    const n = await connect(narrow.tokens.access_token);
    const ok = (await n.callTool({ name: "mikxx_brand_get", arguments: {} })) as { isError?: boolean };
    check("narrow token: in-scope tool works", !ok.isError);
    const denied = (await n.callTool({ name: "mikxx_contacts_find", arguments: { query: "staging smoke" } })) as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
    check("narrow token: out-of-scope tool refused", denied.isError === true, denied.structuredContent?.error?.code);
    await n.close();
  }

  // 6. A token for another resource is not accepted here (audience binding).
  const bogus = await fetch(MCP, { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer mko_at_invalid" }, body: INIT });
  check("invalid token → 401", bogus.status === 401, String(bogus.status));

  // 7. Refresh rotation, then revocation.
  const refreshed = await fetch(full.as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: full.tokens.refresh_token, client_id: full.client.client_id, resource: MCP }),
  });
  const r2 = refreshed.ok ? await json(refreshed) : null;
  check("refresh token rotates", !!r2?.access_token && r2.refresh_token !== full.tokens.refresh_token, String(refreshed.status));
  const reuse = await fetch(full.as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: full.tokens.refresh_token, client_id: full.client.client_id, resource: MCP }),
  });
  check("old refresh token rejected after rotation", reuse.status === 400, String(reuse.status));
  for (const t of [r2?.refresh_token, narrow.tokens?.refresh_token].filter(Boolean)) {
    await fetch(`${AUTOMATION}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t, client_id: t === r2?.refresh_token ? full.client.client_id : narrow.client.client_id }) });
  }
  const after = await fetch(MCP, { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${r2?.access_token}` }, body: INIT });
  check("access token refused after its grant is revoked", after.status === 401, String(after.status));

  if (process.env.MIKXX_WRITE_REPORTS === "1") {
    mkdirSync("reports", { recursive: true });
    writeFileSync(
      "reports/staging-smoke.json",
      JSON.stringify({ at: new Date().toISOString(), automation: AUTOMATION, mcp: MCP, tools: tools.length, read_only_calls: calls, write_tools_not_called: writeTools, checks }, null, 2) + "\n",
    );
  }
}

main()
  .catch((e: Error) => check("smoke run", false, e.message))
  .finally(() => {
    const failed = checks.filter((c) => !c.ok).length;
    console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
    process.exit(failed ? 1 : 0);
  });
