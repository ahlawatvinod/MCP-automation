import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MACHINE_GRANTABLE } from "@mikxx/core";
import { addMember, bearer, createBrand, createUser, startHarness, type Harness } from "./harness.ts";

/**
 * OAuth authorization server for the Claude connector, through app.inject: discovery, dynamic
 * client registration, authorize + consent, token (PKCE, code reuse, refresh rotation),
 * revocation, scope ∩ role at request time, management routes, and API key expiry.
 */
const CB = "https://claude.ai/api/mcp/auth_callback";
const ISSUER = "https://automation.mikxx.test";
const RESOURCE = "https://mcp.mikxx.test/mcp";

let h: Harness;
let brandA: string;
let brandB: string;
let sa: Awaited<ReturnType<typeof createUser>>;
let marketer: Awaited<ReturnType<typeof createUser>>;
let support: Awaited<ReturnType<typeof createUser>>;
let admin: Awaited<ReturnType<typeof createUser>>;

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function register(redirect_uris: string[] = [CB], extra: Record<string, unknown> = {}) {
  return h.app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "Claude", redirect_uris, ...extra } });
}

async function authorize(params: Record<string, string | undefined>) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined) as [string, string][]).toString();
  return h.app.inject({ method: "GET", url: `/oauth/authorize?${qs}` });
}

function authParams(clientId: string, challenge: string, over: Record<string, string | undefined> = {}) {
  return { response_type: "code", client_id: clientId, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st-1", resource: RESOURCE, ...over };
}

const requestIdOf = (location: string) => new URL(location).searchParams.get("request")!;

async function token(payload: Record<string, string>, headers: Record<string, string> = {}) {
  return h.app.inject({ method: "POST", url: "/oauth/token", headers: { ...FORM, ...headers }, payload: form(payload) });
}

/** Full flow for one person on one brand; returns the client, the PKCE verifier and the tokens. */
async function connect(user: { token: string }, brandId: string, scopes: string[], scope?: string) {
  const reg = await register();
  const clientId = reg.json().client_id as string;
  const { verifier, challenge } = pkce();
  const a = await authorize(authParams(clientId, challenge, { scope: scope ?? [...scopes, "offline_access"].join(" ") }));
  expect(a.statusCode).toBe(302);
  const ok = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${requestIdOf(a.headers.location as string)}/approve`, headers: bearer(user.token), payload: { brand_id: brandId, scopes } });
  expect(ok.statusCode, ok.body).toBe(200);
  const code = new URL(ok.json().redirect_to).searchParams.get("code")!;
  const t = await token({ grant_type: "authorization_code", code, redirect_uri: CB, code_verifier: verifier, client_id: clientId, resource: RESOURCE });
  expect(t.statusCode, t.body).toBe(200);
  return { clientId, verifier, code, ...(t.json() as { access_token: string; refresh_token: string; scope: string; expires_in: number }) };
}

const me = (tok: string) => h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(tok) });

beforeAll(async () => {
  h = await startHarness({ PUBLIC_BASE_URL: ISSUER, MCP_PUBLIC_URL: RESOURCE });
  brandA = await createBrand(h, "alpha");
  brandB = await createBrand(h, "beta");
  sa = await createUser(h, "root@mikxx.test", { superadmin: true });
  marketer = await createUser(h, "mark@alpha.test");
  support = await createUser(h, "sup@alpha.test");
  admin = await createUser(h, "admin@alpha.test");
  await addMember(h, marketer.id, brandA, "marketer");
  await addMember(h, support.id, brandA, "support_agent");
  await addMember(h, admin.id, brandA, "brand_admin");
});
afterAll(async () => {
  await h?.close();
});

describe("discovery", () => {
  it("serves RFC 8414 metadata with PKCE S256, registration and offline_access", async () => {
    for (const url of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
      const r = await h.app.inject({ method: "GET", url });
      expect(r.statusCode).toBe(200);
      const m = r.json();
      expect(m).toMatchObject({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        registration_endpoint: `${ISSUER}/oauth/register`,
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
      expect(m.token_endpoint_auth_methods_supported).toEqual(expect.arrayContaining(["none", "client_secret_post", "client_secret_basic"]));
      expect(m.scopes_supported).toContain("offline_access");
      expect(m.scopes_supported).not.toContain("approvals.decide");
      expect(m.scopes_supported).not.toContain("credentials.manage");
    }
  });
});

describe("dynamic client registration", () => {
  it("accepts claude.ai's callback and loopback URIs, refuses anything else", async () => {
    const claude = await register([CB]);
    expect(claude.statusCode).toBe(201);
    expect(claude.json()).toMatchObject({ token_endpoint_auth_method: "none", redirect_uris: [CB] });
    expect(claude.json().client_secret).toBeUndefined();
    expect(claude.headers["cache-control"]).toBe("no-store");
    expect((await register(["http://localhost:53682/callback"])).statusCode).toBe(201);
    expect((await register(["http://127.0.0.1:9999/oauth/callback"])).statusCode).toBe(201);
    for (const bad of ["https://evil.example/cb", "http://evil.example/callback", "https://claude.ai/api/mcp/auth_callback/x", "javascript:alert(1)"]) {
      const r = await register([bad]);
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().error).toBe("invalid_redirect_uri");
    }
    h.deps.config.OAUTH_EXTRA_REDIRECT_URIS = "https://ops.example/cb";
    expect((await register(["https://ops.example/cb"])).statusCode).toBe(201);
    h.deps.config.OAUTH_EXTRA_REDIRECT_URIS = "";
  });

  it("issues a secret once to clients that register for client_secret_post", async () => {
    const r = await register([CB], { token_endpoint_auth_method: "client_secret_post" });
    expect(r.statusCode).toBe(201);
    expect(r.json().client_secret).toMatch(/^mkcs_/);
    const { rows } = await h.owner.query("SELECT secret_hash FROM oauth_clients WHERE client_id = $1", [r.json().client_id]);
    expect(rows[0].secret_hash).toHaveLength(64);
    expect(rows[0].secret_hash).not.toContain(r.json().client_secret);
  });

  it("rejects oversized and malformed registrations", async () => {
    expect((await h.app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [] } })).statusCode).toBe(400);
    const big = await h.app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [CB], client_name: "x".repeat(20_000) } });
    expect(big.statusCode).toBe(413);
  });
});

describe("authorize", () => {
  it("never redirects to an unregistered address (no open redirect)", async () => {
    const { challenge } = pkce();
    const unknown = await authorize(authParams("mkc_nope", challenge));
    expect(unknown.statusCode).toBe(400);
    expect(unknown.headers.location).toBeUndefined();
    const clientId = (await register()).json().client_id;
    const wrong = await authorize(authParams(clientId, challenge, { redirect_uri: "https://evil.example/cb" }));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.headers.location).toBeUndefined();
    expect(wrong.headers["content-type"]).toMatch(/text\/html/);
  });

  it("redirects to the consent page; loopback URIs match on any port", async () => {
    const clientId = (await register(["http://localhost:1111/callback"])).json().client_id;
    const { challenge } = pkce();
    const r = await authorize(authParams(clientId, challenge, { redirect_uri: "http://localhost:2222/callback" }));
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toMatch(new RegExp(`^${ISSUER}/connect\\?request=[0-9a-f-]{36}$`));
  });

  it("requires PKCE S256, response_type=code and the exact MCP resource (RFC 8707)", async () => {
    const clientId = (await register()).json().client_id;
    const { challenge } = pkce();
    const err = async (over: Record<string, string | undefined>) => {
      const r = await authorize(authParams(clientId, challenge, over));
      expect(r.statusCode).toBe(302);
      const u = new URL(r.headers.location as string);
      expect(u.origin + u.pathname).toBe(CB);
      expect(u.searchParams.get("state")).toBe("st-1");
      expect(u.searchParams.get("iss")).toBe(ISSUER);
      return u.searchParams.get("error");
    };
    expect(await err({ code_challenge: undefined })).toBe("invalid_request");
    expect(await err({ code_challenge_method: "plain" })).toBe("invalid_request");
    expect(await err({ code_challenge_method: undefined })).toBe("invalid_request");
    expect(await err({ response_type: "token" })).toBe("unsupported_response_type");
    expect(await err({ resource: undefined })).toBe("invalid_request");
    expect(await err({ resource: "https://other.example/mcp" })).toBe("invalid_target");
    expect(await err({ resource: "https://mcp.mikxx.test/other" })).toBe("invalid_target");
    // Canonical forms of the same URL are accepted.
    for (const resource of ["https://MCP.mikxx.test/mcp/", "https://mcp.mikxx.test:443/mcp"]) {
      const ok = await authorize(authParams(clientId, challenge, { resource }));
      expect(new URL(ok.headers.location as string).pathname).toBe("/connect");
    }
  });
});

describe("consent and tokens", () => {
  it("shows each brand with only the scopes the person's role allows, and refuses more", async () => {
    const clientId = (await register()).json().client_id;
    const { challenge } = pkce();
    const a = await authorize(authParams(clientId, challenge, { scope: "contacts.read campaigns.write approvals.decide openid offline_access" }));
    const id = requestIdOf(a.headers.location as string);
    expect((await h.app.inject({ method: "GET", url: `/v1/oauth/requests/${id}` })).statusCode).toBe(401);
    const view = await h.app.inject({ method: "GET", url: `/v1/oauth/requests/${id}`, headers: bearer(support.token) });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ client: { name: "Claude", redirect_host: "claude.ai" }, requested_scopes: ["contacts.read", "campaigns.write"], offline_access: true, resource: RESOURCE });
    expect(view.json().brands).toEqual([expect.objectContaining({ brand_id: brandA, role: "support_agent", grantable: ["contacts.read"] })]);

    const tooMuch = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${id}/approve`, headers: bearer(support.token), payload: { brand_id: brandA, scopes: ["campaigns.write"] } });
    expect(tooMuch.statusCode).toBe(403);
    const otherBrand = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${id}/approve`, headers: bearer(support.token), payload: { brand_id: brandB, scopes: ["contacts.read"] } });
    expect(otherBrand.statusCode).toBe(403);

    const saView = await h.app.inject({ method: "GET", url: `/v1/oauth/requests/${id}`, headers: bearer(sa.token) });
    expect(saView.json().brands.map((b: { brand_id: string }) => b.brand_id).sort()).toEqual([brandA, brandB].sort());
  });

  it("deny returns access_denied with the client's state", async () => {
    const clientId = (await register()).json().client_id;
    const { challenge } = pkce();
    const a = await authorize(authParams(clientId, challenge));
    const id = requestIdOf(a.headers.location as string);
    const d = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${id}/deny`, headers: bearer(marketer.token) });
    const u = new URL(d.json().redirect_to);
    expect(u.searchParams.get("error")).toBe("access_denied");
    expect(u.searchParams.get("state")).toBe("st-1");
    const again = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${id}/approve`, headers: bearer(marketer.token), payload: { brand_id: brandA, scopes: ["contacts.read"] } });
    expect(again.statusCode).toBe(409);
  });

  it("expired authorization requests cannot be approved", async () => {
    const clientId = (await register()).json().client_id;
    const a = await authorize(authParams(clientId, pkce().challenge));
    const id = requestIdOf(a.headers.location as string);
    await h.owner.query("UPDATE oauth_auth_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    expect((await h.app.inject({ method: "GET", url: `/v1/oauth/requests/${id}`, headers: bearer(marketer.token) })).statusCode).toBe(410);
  });

  it("issues opaque, hashed, audience-bound tokens; /v1/me names the person", async () => {
    const t = await connect(marketer, brandA, ["contacts.read", "contacts.write", "campaigns.read"]);
    expect(t.access_token).toMatch(/^mko_at_/);
    expect(t.refresh_token).toMatch(/^mko_rt_/);
    expect(t.expires_in).toBe(3600);
    expect(t.scope.split(" ").sort()).toEqual(["campaigns.read", "contacts.read", "contacts.write", "offline_access"]);
    const { rows } = await h.owner.query("SELECT token_hash FROM oauth_tokens");
    expect(rows.every((r) => !String(r.token_hash).startsWith("mko_"))).toBe(true);
    const m = await me(t.access_token);
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ kind: "api_key", client_kind: "oauth", brand_id: brandA, user_id: marketer.id, resource: RESOURCE, name: "Claude" });
    expect(m.json().scopes.sort()).toEqual(["campaigns.read", "contacts.read", "contacts.write"]);

    // Brand isolation: the token works on its brand only.
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${brandA}/contacts`, headers: bearer(t.access_token) })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${brandB}/contacts`, headers: bearer(t.access_token) })).statusCode).toBe(403);
    // Audit rows written through an OAuth token name the person (actor_kind mcp, actor_id = user id).
    const c = await h.app.inject({ method: "POST", url: `/v1/brands/${brandA}/contacts`, headers: bearer(t.access_token), payload: { phone: "+919800000001", name: "Via Claude" } });
    expect(c.statusCode, c.body).toBe(201);
    const audit = await h.owner.query("SELECT actor_kind, actor_id FROM audit_log WHERE action = 'contact.created' ORDER BY id DESC LIMIT 1");
    expect(audit.rows[0]).toEqual({ actor_kind: "mcp", actor_id: marketer.id });
    // Machine principals can never act as a person: consent and approval decisions refuse them.
    const asHuman = await h.app.inject({ method: "GET", url: "/v1/me/oauth-grants", headers: bearer(t.access_token) });
    expect(asHuman.statusCode).toBe(403);
  });

  it("refuses a wrong PKCE verifier, a wrong redirect_uri and a wrong resource", async () => {
    const clientId = (await register()).json().client_id;
    const { verifier, challenge } = pkce();
    const exchangeWith = async (over: Record<string, string>) => {
      const a = await authorize(authParams(clientId, challenge));
      const ok = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${requestIdOf(a.headers.location as string)}/approve`, headers: bearer(marketer.token), payload: { brand_id: brandA, scopes: ["contacts.read"] } });
      const code = new URL(ok.json().redirect_to).searchParams.get("code")!;
      return token({ grant_type: "authorization_code", code, redirect_uri: CB, code_verifier: verifier, client_id: clientId, resource: RESOURCE, ...over });
    };
    const badPkce = await exchangeWith({ code_verifier: pkce().verifier });
    expect(badPkce.statusCode).toBe(400);
    expect(badPkce.json()).toMatchObject({ error: "invalid_grant" });
    expect(badPkce.headers["cache-control"]).toBe("no-store");
    expect((await exchangeWith({ redirect_uri: "http://localhost:1/callback" })).json().error).toBe("invalid_grant");
    expect((await exchangeWith({ resource: "https://other.example/mcp" })).json().error).toBe("invalid_target");
    const otherClient = (await register()).json().client_id;
    expect((await exchangeWith({ client_id: otherClient })).json().error).toBe("invalid_grant");
    expect((await exchangeWith({ client_id: "mkc_unknown" })).statusCode).toBe(401);
  });

  it("an authorization code works once; replaying it revokes the tokens it produced", async () => {
    const t = await connect(marketer, brandA, ["contacts.read"]);
    expect((await me(t.access_token)).statusCode).toBe(200);
    const replay = await token({ grant_type: "authorization_code", code: t.code, redirect_uri: CB, code_verifier: t.verifier, client_id: t.clientId });
    expect(replay.json().error).toBe("invalid_grant");
    expect((await me(t.access_token)).statusCode).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId })).json().error).toBe("invalid_grant");
  });

  it("rotates refresh tokens; reusing an old one revokes the whole grant", async () => {
    const t = await connect(marketer, brandA, ["contacts.read"]);
    const r1 = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId, resource: RESOURCE });
    expect(r1.statusCode, r1.body).toBe(200);
    const n1 = r1.json();
    expect(n1.refresh_token).not.toBe(t.refresh_token);
    expect((await me(n1.access_token)).statusCode).toBe(200);
    // JSON bodies are accepted too.
    const r2 = await h.app.inject({ method: "POST", url: "/oauth/token", payload: { grant_type: "refresh_token", refresh_token: n1.refresh_token, client_id: t.clientId } });
    expect(r2.statusCode).toBe(200);
    const n2 = r2.json();
    // Replay of a rotated token: everything under the grant stops working.
    const reuse = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId });
    expect(reuse.json().error).toBe("invalid_grant");
    expect((await me(n2.access_token)).statusCode).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: n2.refresh_token, client_id: t.clientId })).json().error).toBe("invalid_grant");
    const audit = await h.owner.query("SELECT metadata FROM audit_log WHERE action = 'oauth.grant_revoked' ORDER BY id DESC LIMIT 1");
    expect(audit.rows[0].metadata.reason).toBe("refresh_token_reuse");
  });

  it("scopes are the grant ∩ the person's current role; removing the role or disabling the user → 401", async () => {
    const user = await createUser(h, "temp@alpha.test");
    await addMember(h, user.id, brandA, "marketer");
    const t = await connect(user, brandA, ["contacts.read", "contacts.write", "campaigns.write"]);
    expect((await me(t.access_token)).json().scopes.sort()).toEqual(["campaigns.write", "contacts.read", "contacts.write"]);
    await h.owner.query("UPDATE brand_memberships SET role = 'viewer' WHERE user_id = $1", [user.id]);
    expect((await me(t.access_token)).json().scopes).toEqual(["contacts.read"]);
    const write = await h.app.inject({ method: "POST", url: `/v1/brands/${brandA}/contacts`, headers: bearer(t.access_token), payload: { phone: "+919800000002" } });
    expect(write.statusCode).toBe(403);
    await h.owner.query("DELETE FROM brand_memberships WHERE user_id = $1", [user.id]);
    expect((await me(t.access_token)).statusCode).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId })).json().error).toBe("invalid_grant");

    await addMember(h, user.id, brandA, "marketer");
    const t2 = await connect(user, brandA, ["contacts.read"]);
    expect((await me(t2.access_token)).statusCode).toBe(200);
    await h.owner.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
    expect((await me(t2.access_token)).statusCode).toBe(401);
  });

  it("expired access tokens and refresh tokens presented as bearer are refused", async () => {
    const t = await connect(marketer, brandA, ["contacts.read"]);
    expect((await me(t.refresh_token)).statusCode).toBe(401);
    await h.owner.query("UPDATE oauth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'access'");
    expect((await me(t.access_token)).statusCode).toBe(401);
  });

  it("superadmin grants are bounded by machine-grantable scopes", async () => {
    const t = await connect(sa, brandB, ["brand.read", "approvals.read"]);
    const m = (await me(t.access_token)).json();
    expect(m).toMatchObject({ brand_id: brandB, user_id: sa.id });
    expect(m.scopes.sort()).toEqual(["approvals.read", "brand.read"]);
    const r = await h.app.inject({ method: "GET", url: "/v1/admin/users", headers: bearer(t.access_token) });
    expect(r.statusCode).toBe(403);
    expect(MACHINE_GRANTABLE).not.toContain("approvals.decide");
  });
});

describe("revocation and management", () => {
  it("RFC 7009: revoking an access token ends it; revoking the refresh token ends the grant", async () => {
    const t = await connect(marketer, brandA, ["contacts.read"]);
    const r = await h.app.inject({ method: "POST", url: "/oauth/revoke", headers: FORM, payload: form({ token: t.access_token, client_id: t.clientId }) });
    expect(r.statusCode).toBe(200);
    expect((await me(t.access_token)).statusCode).toBe(401);
    const n = (await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId })).json();
    expect((await me(n.access_token)).statusCode).toBe(200);
    // Another client cannot revoke it (answers 200, changes nothing).
    const other = (await register()).json().client_id;
    await h.app.inject({ method: "POST", url: "/oauth/revoke", headers: FORM, payload: form({ token: n.refresh_token, client_id: other }) });
    expect((await me(n.access_token)).statusCode).toBe(200);
    await h.app.inject({ method: "POST", url: "/oauth/revoke", headers: FORM, payload: form({ token: n.refresh_token, client_id: t.clientId }) });
    expect((await me(n.access_token)).statusCode).toBe(401);
    // Unknown tokens: still 200.
    expect((await h.app.inject({ method: "POST", url: "/oauth/revoke", headers: FORM, payload: form({ token: "mko_at_nothing", client_id: t.clientId }) })).statusCode).toBe(200);
  });

  it("a person lists and disconnects their own connections; others cannot", async () => {
    const t = await connect(support, brandA, ["contacts.read"]);
    const list = await h.app.inject({ method: "GET", url: "/v1/me/oauth-grants", headers: bearer(support.token) });
    const mine = list.json().items.find((g: { client_id: string }) => g.client_id === t.clientId);
    expect(mine).toMatchObject({ brand_id: brandA, brand_name: "ALPHA", client_name: "Claude", scopes: ["contacts.read"] });
    expect(JSON.stringify(list.json())).not.toMatch(/mko_|token_hash/);
    expect((await h.app.inject({ method: "DELETE", url: `/v1/me/oauth-grants/${mine.id}`, headers: bearer(marketer.token) })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "DELETE", url: `/v1/me/oauth-grants/${mine.id}`, headers: bearer(support.token) })).statusCode).toBe(200);
    expect((await me(t.access_token)).statusCode).toBe(401);
  });

  it("brand admins see and revoke the brand's connections; other roles and brands cannot", async () => {
    const t = await connect(marketer, brandA, ["contacts.read"]);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${brandA}/oauth-grants`, headers: bearer(marketer.token) })).statusCode).toBe(403);
    const list = await h.app.inject({ method: "GET", url: `/v1/brands/${brandA}/oauth-grants`, headers: bearer(admin.token) });
    expect(list.statusCode).toBe(200);
    const g = list.json().items.find((x: { client_id: string }) => x.client_id === t.clientId);
    expect(g).toMatchObject({ user_id: marketer.id, user_email: "mark@alpha.test" });
    const bList = await h.app.inject({ method: "GET", url: `/v1/brands/${brandB}/oauth-grants`, headers: bearer(sa.token) });
    expect(bList.json().items.map((x: { id: string }) => x.id)).not.toContain(g.id);
    expect((await h.app.inject({ method: "DELETE", url: `/v1/brands/${brandB}/oauth-grants/${g.id}`, headers: bearer(sa.token) })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "DELETE", url: `/v1/brands/${brandA}/oauth-grants/${g.id}`, headers: bearer(admin.token) })).statusCode).toBe(200);
    expect((await me(t.access_token)).statusCode).toBe(401);
  });

  it("superadmins pre-register confidential clients (secret shown once) and disable clients", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/admin/oauth-clients", headers: bearer(admin.token) })).statusCode).toBe(403);
    const bad = await h.app.inject({ method: "POST", url: "/v1/admin/oauth-clients", headers: bearer(sa.token), payload: { name: "Ops", redirect_uris: ["http://ops.example/cb"] } });
    expect(bad.statusCode).toBe(400);
    const c = await h.app.inject({ method: "POST", url: "/v1/admin/oauth-clients", headers: bearer(sa.token), payload: { name: "Team Claude", redirect_uris: [CB], token_endpoint_auth_method: "client_secret_basic" } });
    expect(c.statusCode).toBe(201);
    const { client_id, client_secret } = c.json();
    expect(client_secret).toMatch(/^mkcs_/);
    const list = await h.app.inject({ method: "GET", url: "/v1/admin/oauth-clients", headers: bearer(sa.token) });
    const row = list.json().items.find((x: { client_id: string }) => x.client_id === client_id);
    expect(row).toMatchObject({ name: "Team Claude", created_via: "admin" });
    expect(JSON.stringify(list.json())).not.toContain(client_secret);
    expect(JSON.stringify(list.json())).not.toMatch(/secret_hash/);

    // Confidential client: Basic auth at the token endpoint.
    const { verifier, challenge } = pkce();
    const a = await authorize(authParams(client_id, challenge));
    const ok = await h.app.inject({ method: "POST", url: `/v1/oauth/requests/${requestIdOf(a.headers.location as string)}/approve`, headers: bearer(marketer.token), payload: { brand_id: brandA, scopes: ["contacts.read"] } });
    const code = new URL(ok.json().redirect_to).searchParams.get("code")!;
    const basic = (s: string) => ({ authorization: `Basic ${Buffer.from(`${client_id}:${s}`).toString("base64")}` });
    const wrong = await token({ grant_type: "authorization_code", code, redirect_uri: CB, code_verifier: verifier }, basic("mkcs_wrong"));
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe("invalid_client");
    expect(wrong.headers["www-authenticate"]).toMatch(/Basic/);
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: CB, code_verifier: verifier }, basic(client_secret));
    expect(t.statusCode, t.body).toBe(200);
    expect((await me(t.json().access_token)).statusCode).toBe(200);

    const off = await h.app.inject({ method: "DELETE", url: `/v1/admin/oauth-clients/${client_id}`, headers: bearer(sa.token) });
    expect(off.json()).toMatchObject({ disabled: true, grants_revoked: 1 });
    expect((await me(t.json().access_token)).statusCode).toBe(401);
    expect((await authorize(authParams(client_id, challenge))).statusCode).toBe(400);
  });

  it("rejects unsupported grant types and form bodies outside /oauth", async () => {
    const clientId = (await register()).json().client_id;
    const r = await token({ grant_type: "password", client_id: clientId, username: "a", password: "b" });
    expect(r.json().error).toBe("unsupported_grant_type");
    const f = await h.app.inject({ method: "POST", url: "/v1/auth/login", headers: FORM, payload: form({ email: "a@b.c", password: "x" }) });
    expect(f.statusCode).toBe(415);
  });
});

describe("API keys", () => {
  it("support an expiry; expired keys stop working; listing shows prefix, last use and expiry", async () => {
    const r = await h.app.inject({
      method: "POST", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token),
      payload: { name: "short", client_kind: "mcp", scopes: ["brand.read"], expires_in_days: 7 },
    });
    expect(r.statusCode).toBe(201);
    const { key, id, expires_at } = r.json();
    expect(Date.parse(expires_at)).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect((await me(key)).statusCode).toBe(200);
    let list = (await h.app.inject({ method: "GET", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token) })).json().items;
    let row = list.find((k: { id: string }) => k.id === id);
    expect(row).toMatchObject({ active: true, revoked_at: null });
    expect(row.prefix).toMatch(/^mkx_mcp_/);
    expect(row.last_used_at).not.toBeNull();
    expect(JSON.stringify(list)).not.toContain(key);

    await h.owner.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    expect((await me(key)).statusCode).toBe(401);
    list = (await h.app.inject({ method: "GET", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token) })).json().items;
    row = list.find((k: { id: string }) => k.id === id);
    expect(row.active).toBe(false);

    const bad = await h.app.inject({ method: "POST", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token), payload: { name: "x", client_kind: "mcp", scopes: ["brand.read"], expires_in_days: 0 } });
    expect(bad.statusCode).toBe(400);
  });

  it("keys without expiry keep working and revocation is immediate", async () => {
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${brandA}/api-keys`, headers: bearer(sa.token), payload: { name: "plain", client_kind: "mcp", scopes: ["brand.read"] } });
    const { key, id, expires_at } = r.json();
    expect(expires_at).toBeNull();
    expect((await me(key)).statusCode).toBe(200);
    await h.app.inject({ method: "DELETE", url: `/v1/brands/${brandA}/api-keys/${id}`, headers: bearer(sa.token) });
    expect((await me(key)).statusCode).toBe(401);
  });
});

describe("setup wizard item", () => {
  it("claude-connector reports URLs and counts without secrets, and its test checks discovery", async () => {
    const { setupItem } = await import("../../apps/api/src/services/setup.ts");
    const item = setupItem("claude-connector")!;
    expect(item.scope).toBe("platform");
    const p = { kind: "user", id: sa.id, email: sa.email, name: "root", isSuperadmin: true, memberships: {} } as const;
    const status = await h.deps.db.platform((tx) => item.status({ tx, deps: h.deps, principal: p, req: { server: h.app } as never, brandId: null }));
    expect(status.state).toBe("connected");
    expect(status.masked).toMatchObject({ mcp_url: RESOURCE, issuer: ISSUER });
    expect(JSON.stringify(status)).not.toMatch(/mko_|mkx_|mkcs_/);
    // MCP server not running here: the test action reports it instead of claiming success.
    h.deps.config.MCP_PUBLIC_URL = "http://127.0.0.1:1/mcp";
    try {
      const r = await h.deps.db.platform((tx) => item.run({ tx, deps: h.deps, principal: p, req: { server: h.app } as never, brandId: null }, "test", {}));
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/unreachable/);
    } finally {
      h.deps.config.MCP_PUBLIC_URL = RESOURCE;
    }
  });
});
