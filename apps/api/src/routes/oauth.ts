import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { BrandRole } from "@mikxx/core";
import { z } from "zod";
import { principal, requireHuman, requireSuperadmin, authorize } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import { HttpError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { BrandParams, Uuid, doc, parse } from "../http.ts";
import {
  CODE_TTL_S, ACCESS_TTL_S, OAUTH_SCOPES, OFFLINE_ACCESS, OAuthError, REFRESH_PREFIX, REQUEST_TTL_S,
  adminRedirectAllowed, canonicalResource, connectorCounts, dashboardOf, dcrRedirectAllowed, findClient, grantableFor,
  issueTokens, issuerOf, mcpResourceOf, newClientId, newClientSecret, newCode, parseScopes, redirectMatches, revokeGrant,
  secretMatches, sha256, verifyPkce, withParams, type ClientRow,
} from "../services/oauth.ts";
import { registerSetupItem } from "../services/setup.ts";

/**
 * OAuth for the Claude connector. Discovery (RFC 8414), dynamic client registration
 * (RFC 7591), authorize with PKCE S256 + resource (RFC 8707), consent in the dashboard,
 * token (code + refresh with rotation), revocation (RFC 7009), and grant/client management.
 * Every value read from config is read per request (tests and the wizard may change it).
 */
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;

const Registration = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().max(100).optional(),
  token_endpoint_auth_method: z.enum(AUTH_METHODS).default("none"),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(2000).optional(),
});
const AdminClient = z.object({
  name: z.string().min(1).max(100),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  token_endpoint_auth_method: z.enum(AUTH_METHODS).default("client_secret_post"),
});
const Approve = z.object({ brand_id: Uuid, scopes: z.array(z.string()).min(1).max(60) });
const RequestParams = z.object({ id: Uuid });
const GrantParams = z.object({ grantId: Uuid });
const BrandGrantParams = z.object({ brandId: Uuid, grantId: Uuid });

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

function metadata(app: FastifyInstance) {
  const issuer = issuerOf(app.deps.config);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
    scopes_supported: [...OAUTH_SCOPES, OFFLINE_ACCESS],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${issuer}/docs`,
  };
}

function errorPage(reply: FastifyReply, status: number, message: string) {
  const safe = message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return reply
    .status(status)
    .header("content-type", "text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .send(`<!doctype html><meta charset="utf-8"><title>Mikxx</title><body style="font-family:system-ui;padding:3rem;color:#333"><h1>Cannot connect</h1><p>${safe}</p></body>`);
}

function sendOAuthError(reply: FastifyReply, e: OAuthError, basicAttempted = false) {
  if (e.status === 401 && basicAttempted) reply.header("www-authenticate", 'Basic realm="mikxx"');
  return reply.status(e.status).headers(NO_STORE).send(e.body());
}

/** RFC 6749 section 2.3: client_secret_basic, client_secret_post, or none (public client). */
async function authenticateClient(tx: Tx, req: FastifyRequest, body: Record<string, unknown>): Promise<ClientRow> {
  let id = str(body.client_id);
  let secret = str(body.client_secret);
  const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  if (basic) {
    const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i < 0) throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
    try {
      id = decodeURIComponent(decoded.slice(0, i).replace(/\+/g, " "));
      secret = decodeURIComponent(decoded.slice(i + 1).replace(/\+/g, " "));
    } catch {
      throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
    }
  }
  const client = await findClient(tx, id);
  if (!client || client.disabled_at) throw new OAuthError("invalid_client", "Unknown or disabled client", 401);
  if (client.token_endpoint_auth_method !== "none" && !secretMatches(secret, client.secret_hash)) {
    throw new OAuthError("invalid_client", "Client authentication failed", 401);
  }
  return client;
}

function tokenResponse(t: { access: string; refresh: string }, scopes: string[]) {
  return { access_token: t.access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: t.refresh, scope: scopes.join(" ") };
}

export default async function oauthRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app.deps;
  const config = () => app.deps.config;

  // Discovery ------------------------------------------------------------------------------
  const asMeta = { schema: { tags: ["oauth"], summary: "OAuth authorization server metadata (RFC 8414)", security: [] } };
  app.get("/.well-known/oauth-authorization-server", asMeta, async (_req, reply) => reply.header("cache-control", "public, max-age=300").send(metadata(app)));
  app.get("/.well-known/openid-configuration", asMeta, async (_req, reply) => reply.header("cache-control", "public, max-age=300").send(metadata(app)));

  // Dynamic client registration (RFC 7591) ---------------------------------------------------
  app.post(
    "/oauth/register",
    {
      schema: { tags: ["oauth"], summary: "Dynamic client registration (RFC 7591)", security: [] },
      bodyLimit: 8 * 1024,
      // Per IP. claude.ai registers from Anthropic's shared egress, so keep this generous.
      config: { rateLimit: { max: 100, timeWindow: "10 minutes" } },
    },
    async (req, reply) => {
      const r = Registration.safeParse(req.body ?? {});
      if (!r.success) return reply.status(400).headers(NO_STORE).send({ error: "invalid_client_metadata", error_description: r.error.issues[0]?.message ?? "Invalid metadata" });
      const body = r.data;
      const bad = body.redirect_uris.find((u) => !dcrRedirectAllowed(u, config()));
      if (bad) {
        return reply.status(400).headers(NO_STORE).send({
          error: "invalid_redirect_uri",
          error_description: "Allowed redirect URIs: https://claude.ai/api/mcp/auth_callback, http://localhost or http://127.0.0.1 loopback, or a URI the operator listed",
        });
      }
      if (body.grant_types?.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
        return reply.status(400).headers(NO_STORE).send({ error: "invalid_client_metadata", error_description: "Only authorization_code and refresh_token are supported" });
      }
      if (body.response_types?.some((t) => t !== "code")) {
        return reply.status(400).headers(NO_STORE).send({ error: "invalid_client_metadata", error_description: "Only response_type code is supported" });
      }
      const clientId = newClientId();
      const secret = body.token_endpoint_auth_method === "none" ? null : newClientSecret();
      const name = (body.client_name ?? "MCP client").replace(/[\u0000-\u001f]/g, "").trim() || "MCP client";
      const row = await db.platform(async (tx) => {
        const c = await one<{ created_at: Date }>(
          tx,
          `INSERT INTO oauth_clients (client_id, name, redirect_uris, token_endpoint_auth_method, secret_hash, secret_prefix, created_via, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,'dcr',$7) RETURNING created_at`,
          [clientId, name, body.redirect_uris, body.token_endpoint_auth_method, secret ? sha256(secret.secret) : null, secret?.prefix ?? null, { user_agent: String(req.headers["user-agent"] ?? "").slice(0, 200) }],
        );
        await audit(tx, {
          brandId: null, actorKind: "mcp", actorId: clientId, action: "oauth.client_registered", targetType: "oauth_client", targetId: clientId,
          metadata: { name, redirect_uris: body.redirect_uris, auth_method: body.token_endpoint_auth_method }, ip: req.ip,
        });
        return c!;
      });
      return reply.status(201).headers(NO_STORE).send({
        client_id: clientId,
        client_id_issued_at: Math.floor(new Date(row.created_at).getTime() / 1000),
        ...(secret ? { client_secret: secret.secret, client_secret_expires_at: 0 } : {}),
        client_name: name,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: body.token_endpoint_auth_method,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: [...OAUTH_SCOPES, OFFLINE_ACCESS].join(" "),
      });
    },
  );

  // Authorization endpoint -------------------------------------------------------------------
  app.get("/oauth/authorize", { schema: { tags: ["oauth"], summary: "Start authorization (code + PKCE S256 + resource); redirects to the consent page", security: [] } }, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const clientId = str(q.client_id);
    const redirectUri = str(q.redirect_uri);
    const out = await db.platform(async (tx) => {
      // Housekeeping: drop authorization requests that expired a day ago.
      await tx.query("DELETE FROM oauth_auth_requests WHERE expires_at < now() - interval '1 day'");
      const client = await findClient(tx, clientId);
      if (!client || client.disabled_at) return { page: "Unknown or disabled application (client_id)." } as const;
      if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) return { page: "The redirect address does not match this application's registration." } as const;

      const fail = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: str(q.state), iss: issuerOf(config()) }) });
      if (str(q.response_type) !== "code") return fail("unsupported_response_type", "response_type must be code");
      const challenge = str(q.code_challenge);
      if (!challenge || !/^[A-Za-z0-9\-_]{43,128}$/.test(challenge) || str(q.code_challenge_method) !== "S256") {
        return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
      }
      if (Array.isArray(q.resource)) return fail("invalid_target", "Exactly one resource is allowed");
      const resource = canonicalResource(str(q.resource));
      if (!str(q.resource)) return fail("invalid_request", "resource is required (RFC 8707)");
      if (resource !== mcpResourceOf(config())) return fail("invalid_target", "Unknown resource; use the Mikxx MCP URL");
      const state = str(q.state);
      if (state && state.length > 2048) return fail("invalid_request", "state is too long");

      const { scopes, offline } = parseScopes(str(q.scope));
      const row = await one<{ id: string }>(
        tx,
        `INSERT INTO oauth_auth_requests (client_id, redirect_uri, state, code_challenge, scopes, resource, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7)) RETURNING id`,
        [client.client_id, redirectUri, state ?? null, challenge, offline ? [...scopes, OFFLINE_ACCESS] : scopes, resource, REQUEST_TTL_S],
      );
      return { redirect: `${dashboardOf(config())}/connect?request=${row!.id}` } as const;
    });
    if ("page" in out) return errorPage(reply, 400, out.page!);
    return reply.header("cache-control", "no-store").redirect(out.redirect, 302);
  });

  // Scopes a machine key or OAuth client can hold (for the dashboard's key and consent forms).
  app.get("/v1/oauth/scopes", { schema: { ...doc("oauth", "Scopes grantable to API keys and OAuth clients"), security: [] } }, async () => ({
    scopes: [...OAUTH_SCOPES],
  }));

  // Consent API (dashboard, signed-in people only) -------------------------------------------
  async function loadRequest(tx: Tx, id: string, lock = false) {
    const r = await one<{
      id: string; client_id: string; redirect_uri: string; state: string | null; code_challenge: string; scopes: string[]; resource: string;
      status: string; live: boolean; expires_at: string; client_name: string; created_via: string; disabled_at: string | null;
    }>(
      tx,
      `SELECT r.*, (r.expires_at > now()) AS live, c.name AS client_name, c.created_via, c.disabled_at
         FROM oauth_auth_requests r JOIN oauth_clients c ON c.client_id = r.client_id WHERE r.id = $1 ${lock ? "FOR UPDATE OF r" : ""}`,
      [id],
    );
    if (!r || r.disabled_at) throw notFound("Authorization request");
    if (r.status !== "pending") throw conflict("This request was already answered", { status: r.status });
    if (!r.live) throw new HttpError(410, "expired", "This request expired. Start the connection again from Claude.");
    return r;
  }

  async function brandsFor(p: Extract<ReturnType<typeof principal>, { kind: "user" }>) {
    if (p.isSuperadmin) {
      const rows = await db.platform((tx) => many<{ id: string; name: string; slug: string }>(tx, "SELECT id, name, slug FROM brands WHERE status = 'active' ORDER BY name"));
      return rows.map((b) => ({ brand_id: b.id, name: b.name, slug: b.slug, role: "superadmin" as string, grantable: grantableFor(true, null) }));
    }
    const rows = await db.anonymous((tx) => many<{ brand_id: string; role: BrandRole; slug: string; name: string }>(tx, "SELECT * FROM auth_user_memberships($1)", [p.id]));
    return rows.map((m) => ({ brand_id: m.brand_id, name: m.name, slug: m.slug, role: m.role as string, grantable: grantableFor(false, m.role) }));
  }

  app.get("/v1/oauth/requests/:id", { schema: doc("oauth", "Consent screen data for a pending authorization request", { params: RequestParams }), preHandler: app.authenticate }, async (req) => {
    const p = requireHuman(req);
    const { id } = parse(RequestParams, req.params);
    const r = await db.platform((tx) => loadRequest(tx, id));
    const requested = r.scopes.filter((s) => s !== OFFLINE_ACCESS);
    const brands = (await brandsFor(p)).map((b) => ({ ...b, grantable: b.grantable.filter((s) => requested.includes(s)) }));
    return {
      id: r.id,
      client: { id: r.client_id, name: r.client_name, created_via: r.created_via, redirect_host: new URL(r.redirect_uri).host },
      resource: r.resource,
      requested_scopes: requested,
      offline_access: r.scopes.includes(OFFLINE_ACCESS),
      expires_at: r.expires_at,
      brands,
    };
  });

  app.post("/v1/oauth/requests/:id/approve", { schema: doc("oauth", "Approve: grant the client access to one brand with the chosen scopes", { params: RequestParams, body: Approve }), preHandler: app.authenticate }, async (req) => {
    const p = requireHuman(req);
    const { id } = parse(RequestParams, req.params);
    const body = parse(Approve, req.body);
    const brand = (await brandsFor(p)).find((b) => b.brand_id === body.brand_id);
    if (!brand) throw forbidden("You have no access to this brand");
    return db.platform(async (tx) => {
      const r = await loadRequest(tx, id, true);
      const allowed = brand.grantable.filter((s) => r.scopes.includes(s));
      const denied = body.scopes.filter((s) => !allowed.includes(s));
      if (denied.length) throw forbidden(`Not grantable here: ${denied.join(", ")}`);
      const scopes = [...new Set(body.scopes)];
      const code = newCode();
      await tx.query(
        `INSERT INTO oauth_codes (code_hash, request_id, brand_id, user_id, client_id, scopes, resource, redirect_uri, code_challenge, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(secs => $10))`,
        [sha256(code), r.id, body.brand_id, p.id, r.client_id, r.scopes.includes(OFFLINE_ACCESS) ? [...scopes, OFFLINE_ACCESS] : scopes, r.resource, r.redirect_uri, r.code_challenge, CODE_TTL_S],
      );
      await tx.query("UPDATE oauth_auth_requests SET status = 'approved', decided_by = $2 WHERE id = $1", [r.id, p.id]);
      await audit(tx, {
        brandId: body.brand_id, actorKind: "user", actorId: p.id, action: "oauth.consent_approved", targetType: "oauth_client", targetId: r.client_id,
        metadata: { client_name: r.client_name, scopes, resource: r.resource }, ip: req.ip,
      });
      return { redirect_to: withParams(r.redirect_uri, { code, state: r.state, iss: issuerOf(config()) }) };
    });
  });

  app.post("/v1/oauth/requests/:id/deny", { schema: doc("oauth", "Deny an authorization request", { params: RequestParams }), preHandler: app.authenticate }, async (req) => {
    const p = requireHuman(req);
    const { id } = parse(RequestParams, req.params);
    return db.platform(async (tx) => {
      const r = await loadRequest(tx, id, true);
      await tx.query("UPDATE oauth_auth_requests SET status = 'denied', decided_by = $2 WHERE id = $1", [r.id, p.id]);
      await audit(tx, { brandId: null, actorKind: "user", actorId: p.id, action: "oauth.consent_denied", targetType: "oauth_client", targetId: r.client_id, ip: req.ip });
      return { redirect_to: withParams(r.redirect_uri, { error: "access_denied", error_description: "The user denied access", state: r.state, iss: issuerOf(config()) }) };
    });
  });

  // Token endpoint -----------------------------------------------------------------------------
  app.post(
    "/oauth/token",
    {
      schema: { tags: ["oauth"], summary: "Token endpoint: authorization_code (PKCE) and refresh_token (rotating)", security: [] },
      bodyLimit: 16 * 1024,
      config: { rateLimit: { max: 60, timeWindow: "1 minute", hook: "preHandler", keyGenerator: (req: FastifyRequest) => `${req.ip}|${str((req.body as Record<string, unknown> | undefined)?.client_id) ?? ""}` } },
    },
    async (req, reply) => {
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const basicAttempted = /^Basic\s/i.test(req.headers.authorization ?? "");
      try {
        const out = await db.platform(async (tx) => {
          const client = await authenticateClient(tx, req, body);
          const grantType = str(body.grant_type);
          if (grantType === "authorization_code") return exchangeCode(tx, req, client, body);
          if (grantType === "refresh_token") return refresh(tx, req, client, body);
          throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
        });
        if (out instanceof OAuthError) return sendOAuthError(reply, out, basicAttempted);
        return reply.headers(NO_STORE).send(out);
      } catch (e) {
        if (e instanceof OAuthError) return sendOAuthError(reply, e, basicAttempted);
        throw e;
      }
    },
  );

  /** Returns an OAuthError (instead of throwing) when the transaction must still commit, e.g. a revocation. */
  async function exchangeCode(tx: Tx, req: FastifyRequest, client: ClientRow, body: Record<string, unknown>) {
    const code = str(body.code);
    if (!code) throw new OAuthError("invalid_request", "code is required");
    const c = await one<{
      code_hash: string; brand_id: string; user_id: string; client_id: string; scopes: string[]; resource: string; redirect_uri: string;
      code_challenge: string; live: boolean; used_at: string | null; grant_id: string | null;
    }>(tx, "SELECT *, (expires_at > now()) AS live FROM oauth_codes WHERE code_hash = $1 FOR UPDATE", [sha256(code)]);
    if (!c || c.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Unknown authorization code");
    if (c.used_at) {
      // RFC 6749 section 4.1.2: a replayed code revokes what it produced.
      if (c.grant_id) await revokeGrant(tx, c.grant_id, { by: null, reason: "code_reuse", actorKind: "system", actorId: null, ip: req.ip });
      return new OAuthError("invalid_grant", "Authorization code already used");
    }
    if (!c.live) throw new OAuthError("invalid_grant", "Authorization code expired");
    if (str(body.redirect_uri) !== c.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request");
    if (body.resource !== undefined && canonicalResource(str(body.resource)) !== c.resource) throw new OAuthError("invalid_target", "resource does not match the authorization");
    if (!verifyPkce(str(body.code_verifier), c.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");

    const scopes = c.scopes.filter((s) => s !== OFFLINE_ACCESS);
    const g = await one<{ id: string; brand_id: string }>(
      tx,
      "INSERT INTO oauth_grants (brand_id, user_id, client_id, client_name, scopes, resource) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, brand_id",
      [c.brand_id, c.user_id, client.client_id, client.name, scopes, c.resource],
    );
    await tx.query("UPDATE oauth_codes SET used_at = now(), grant_id = $2 WHERE code_hash = $1", [c.code_hash, g!.id]);
    const tokens = await issueTokens(tx, g!);
    await audit(tx, {
      brandId: c.brand_id, actorKind: "mcp", actorId: c.user_id, action: "oauth.grant_created", targetType: "oauth_grant", targetId: g!.id,
      metadata: { client_id: client.client_id, client_name: client.name, scopes, resource: c.resource }, ip: req.ip,
    });
    return tokenResponse(tokens, c.scopes);
  }

  async function refresh(tx: Tx, req: FastifyRequest, client: ClientRow, body: Record<string, unknown>) {
    const token = str(body.refresh_token);
    if (!token?.startsWith(REFRESH_PREFIX)) throw new OAuthError("invalid_grant", "Unknown refresh token");
    const t = await one<{ id: string; grant_id: string; brand_id: string; live: boolean; revoked_at: string | null; replaced_by: string | null }>(
      tx,
      "SELECT id, grant_id, brand_id, (expires_at > now()) AS live, revoked_at, replaced_by FROM oauth_tokens WHERE token_hash = $1 AND kind = 'refresh' FOR UPDATE",
      [sha256(token)],
    );
    if (!t) throw new OAuthError("invalid_grant", "Unknown refresh token");
    const g = await one<{ id: string; brand_id: string; user_id: string; client_id: string; scopes: string[]; resource: string; revoked_at: string | null }>(
      tx,
      "SELECT * FROM oauth_grants WHERE id = $1 FOR UPDATE",
      [t.grant_id],
    );
    if (!g || g.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Unknown refresh token");
    if (t.replaced_by) {
      // Rotation reuse: someone holds an old refresh token. Revoke everything under the grant.
      await revokeGrant(tx, g.id, { by: null, reason: "refresh_token_reuse", actorKind: "system", actorId: null, ip: req.ip });
      return new OAuthError("invalid_grant", "Refresh token already used; the connection was revoked");
    }
    if (t.revoked_at || g.revoked_at) throw new OAuthError("invalid_grant", "Refresh token revoked");
    if (!t.live) throw new OAuthError("invalid_grant", "Refresh token expired");
    if (body.resource !== undefined && canonicalResource(str(body.resource)) !== g.resource) throw new OAuthError("invalid_target", "resource does not match the grant");
    const requested = str(body.scope)?.split(/\s+/).filter((s) => s && s !== OFFLINE_ACCESS) ?? [];
    if (requested.some((s) => !g.scopes.includes(s))) throw new OAuthError("invalid_scope", "Scope exceeds the original grant");

    const u = await one<{ status: string; is_superadmin: boolean; role: string | null; brand_status: string }>(
      tx,
      `SELECT u.status, u.is_superadmin, m.role, b.status AS brand_status FROM users u JOIN brands b ON b.id = $2
         LEFT JOIN brand_memberships m ON m.user_id = u.id AND m.brand_id = b.id WHERE u.id = $1`,
      [g.user_id, g.brand_id],
    );
    if (!u || u.status !== "active" || u.brand_status !== "active" || (!u.is_superadmin && !u.role)) {
      throw new OAuthError("invalid_grant", "The user no longer has access to this brand");
    }
    const tokens = await issueTokens(tx, g);
    await tx.query("UPDATE oauth_tokens SET replaced_by = $2 WHERE id = $1", [t.id, tokens.refreshId]);
    await tx.query("UPDATE oauth_grants SET last_used_at = now() WHERE id = $1", [g.id]);
    await audit(tx, { brandId: g.brand_id, actorKind: "mcp", actorId: g.user_id, action: "oauth.token_refreshed", targetType: "oauth_grant", targetId: g.id, metadata: { client_id: client.client_id }, ip: req.ip });
    return tokenResponse(tokens, [...g.scopes, OFFLINE_ACCESS]);
  }

  // Revocation (RFC 7009) ------------------------------------------------------------------------
  app.post(
    "/oauth/revoke",
    { schema: { tags: ["oauth"], summary: "Revoke an access or refresh token (RFC 7009)", security: [] }, bodyLimit: 16 * 1024, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const basicAttempted = /^Basic\s/i.test(req.headers.authorization ?? "");
      try {
        await db.platform(async (tx) => {
          const client = await authenticateClient(tx, req, body);
          const token = str(body.token);
          if (!token) throw new OAuthError("invalid_request", "token is required");
          const t = await one<{ id: string; kind: string; grant_id: string; client_id: string; user_id: string; brand_id: string }>(
            tx,
            "SELECT t.id, t.kind, t.grant_id, g.client_id, g.user_id, g.brand_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = $1",
            [sha256(token)],
          );
          // Unknown tokens and other clients' tokens: answer 200 and do nothing (RFC 7009 section 2.2).
          if (!t || t.client_id !== client.client_id) return;
          if (t.kind === "refresh") {
            await revokeGrant(tx, t.grant_id, { by: null, reason: "client_revoked", actorKind: "mcp", actorId: t.user_id, ip: req.ip });
          } else {
            await tx.query("UPDATE oauth_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [t.id]);
            await audit(tx, { brandId: t.brand_id, actorKind: "mcp", actorId: t.user_id, action: "oauth.token_revoked", targetType: "oauth_grant", targetId: t.grant_id, ip: req.ip });
          }
        });
        return reply.headers(NO_STORE).send({});
      } catch (e) {
        if (e instanceof OAuthError) return sendOAuthError(reply, e, basicAttempted);
        throw e;
      }
    },
  );

  // Management: a person's own connections --------------------------------------------------------
  const GRANT_COLUMNS = "g.id, g.brand_id, g.user_id, g.client_id, g.client_name, g.scopes, g.resource, g.created_at, g.last_used_at";

  app.get("/v1/me/oauth-grants", { schema: doc("oauth", "My connected apps (active OAuth grants)"), preHandler: app.authenticate }, async (req) => {
    const p = requireHuman(req);
    return {
      items: await db.platform((tx) =>
        many(tx, `SELECT ${GRANT_COLUMNS}, b.name AS brand_name FROM oauth_grants g JOIN brands b ON b.id = g.brand_id WHERE g.user_id = $1 AND g.revoked_at IS NULL ORDER BY g.created_at DESC`, [p.id]),
      ),
    };
  });

  app.delete("/v1/me/oauth-grants/:grantId", { schema: doc("oauth", "Disconnect one of my connected apps", { params: GrantParams }), preHandler: app.authenticate }, async (req) => {
    const p = requireHuman(req);
    const { grantId } = parse(GrantParams, req.params);
    await db.platform(async (tx) => {
      const g = await one(tx, "SELECT 1 FROM oauth_grants WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [grantId, p.id]);
      if (!g) throw notFound("Connection");
      await revokeGrant(tx, grantId, { by: p.id, reason: "user_revoked", actorKind: "user", actorId: p.id, ip: req.ip });
    });
    return { revoked: true };
  });

  // Management: brand admins ----------------------------------------------------------------------
  app.get("/v1/brands/:brandId/oauth-grants", { schema: doc("oauth", "Connected apps on this brand (brand admin)", { params: BrandParams }), preHandler: app.authenticate }, async (req) => {
    const { brandId } = parse(BrandParams, req.params);
    authorize(req, brandId, "brand.manage");
    requireHuman(req);
    return {
      items: await db.brand(brandId, (tx) =>
        many(tx, `SELECT ${GRANT_COLUMNS}, u.email AS user_email, u.name AS user_name FROM oauth_grants g LEFT JOIN users u ON u.id = g.user_id WHERE g.revoked_at IS NULL ORDER BY g.created_at DESC`),
      ),
    };
  });

  app.delete("/v1/brands/:brandId/oauth-grants/:grantId", { schema: doc("oauth", "Revoke a connected app on this brand (brand admin)", { params: BrandGrantParams }), preHandler: app.authenticate }, async (req) => {
    const { brandId, grantId } = parse(BrandGrantParams, req.params);
    authorize(req, brandId, "brand.manage");
    const p = requireHuman(req);
    await db.brand(brandId, async (tx) => {
      const g = await one(tx, "SELECT 1 FROM oauth_grants WHERE id = $1 AND brand_id = $2 AND revoked_at IS NULL", [grantId, brandId]);
      if (!g) throw notFound("Connection");
      await revokeGrant(tx, grantId, { by: p.id, reason: "admin_revoked", actorKind: "user", actorId: p.id, ip: req.ip });
    });
    return { revoked: true };
  });

  // Management: OAuth clients (superadmin) ----------------------------------------------------------
  app.get("/v1/admin/oauth-clients", { schema: doc("admin", "OAuth clients (superadmin)"), preHandler: app.authenticate }, async (req) => {
    requireSuperadmin(req);
    return {
      items: await db.platform((tx) =>
        many(
          tx,
          `SELECT c.client_id, c.name, c.redirect_uris, c.token_endpoint_auth_method, c.secret_prefix, c.created_via, c.created_at, c.disabled_at,
                  (SELECT count(*) FROM oauth_grants g WHERE g.client_id = c.client_id AND g.revoked_at IS NULL) AS active_grants,
                  (SELECT max(g.last_used_at) FROM oauth_grants g WHERE g.client_id = c.client_id) AS last_used_at
             FROM oauth_clients c ORDER BY c.created_at DESC LIMIT 200`,
        ),
      ),
    };
  });

  app.post("/v1/admin/oauth-clients", { schema: doc("admin", "Pre-register an OAuth client (superadmin); the secret is shown once", { body: AdminClient }), preHandler: app.authenticate }, async (req, reply) => {
    const admin = requireSuperadmin(req);
    const body = parse(AdminClient, req.body);
    const bad = body.redirect_uris.find((u) => !adminRedirectAllowed(u));
    if (bad) throw badRequest("Redirect URIs must be https or http loopback, without a fragment", { redirect_uri: bad });
    const clientId = newClientId();
    const secret = body.token_endpoint_auth_method === "none" ? null : newClientSecret();
    await db.platform(async (tx) => {
      await tx.query(
        `INSERT INTO oauth_clients (client_id, name, redirect_uris, token_endpoint_auth_method, secret_hash, secret_prefix, created_via, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,'admin',$7)`,
        [clientId, body.name, body.redirect_uris, body.token_endpoint_auth_method, secret ? sha256(secret.secret) : null, secret?.prefix ?? null, admin.id],
      );
      await audit(tx, {
        brandId: null, actorKind: "user", actorId: admin.id, action: "oauth.client_created", targetType: "oauth_client", targetId: clientId,
        metadata: { name: body.name, redirect_uris: body.redirect_uris, auth_method: body.token_endpoint_auth_method, secret_prefix: secret?.prefix ?? null }, ip: req.ip,
      });
    });
    return reply.status(201).send({
      client_id: clientId,
      name: body.name,
      redirect_uris: body.redirect_uris,
      token_endpoint_auth_method: body.token_endpoint_auth_method,
      ...(secret ? { client_secret: secret.secret, note: "Store this secret now; it is not shown again." } : {}),
    });
  });

  app.delete("/v1/admin/oauth-clients/:clientId", { schema: doc("admin", "Disable an OAuth client and revoke its grants (superadmin)"), preHandler: app.authenticate }, async (req) => {
    const admin = requireSuperadmin(req);
    const { clientId } = parse(z.object({ clientId: z.string().min(1).max(100) }), req.params);
    const revoked = await db.platform(async (tx) => {
      const c = await one(tx, "UPDATE oauth_clients SET disabled_at = now() WHERE client_id = $1 AND disabled_at IS NULL RETURNING client_id", [clientId]);
      if (!c) throw notFound("OAuth client");
      const grants = await many<{ id: string }>(tx, "SELECT id FROM oauth_grants WHERE client_id = $1 AND revoked_at IS NULL", [clientId]);
      for (const g of grants) await revokeGrant(tx, g.id, { by: admin.id, reason: "client_disabled", actorKind: "user", actorId: admin.id, ip: req.ip });
      await audit(tx, { brandId: null, actorKind: "user", actorId: admin.id, action: "oauth.client_disabled", targetType: "oauth_client", targetId: clientId, metadata: { grants_revoked: grants.length }, ip: req.ip });
      return grants.length;
    });
    return { disabled: true, grants_revoked: revoked };
  });
}

// Setup wizard: Claude connector (platform item). Never shows a secret; never claims "verified":
// only a real claude.ai connection proves the public deployment works.
registerSetupItem({
  id: "claude-connector",
  scope: "platform",
  group: "claude",
  title: "Claude connector",
  order: 90,
  actions: () => [{ id: "test", label: "Test" }],
  async status({ tx, deps }) {
    const counts = await connectorCounts(tx);
    const mcp = mcpResourceOf(deps.config);
    const issuer = issuerOf(deps.config);
    const httpsReady = mcp.startsWith("https://") && issuer.startsWith("https://");
    return {
      state: httpsReady ? "connected" : "in_progress",
      summary: httpsReady ? `${counts.grants} OAuth connections · ${counts.api_keys} MCP keys` : "Set MCP_PUBLIC_URL and PUBLIC_BASE_URL to public https addresses",
      masked: {
        mcp_url: mcp,
        issuer,
        auth_modes: "OAuth (per user) · API key (per brand)",
        oauth_clients: String(counts.clients),
        oauth_grants: String(counts.grants),
        mcp_api_keys: String(counts.api_keys),
      },
      error: null,
    };
  },
  async run({ req, deps }, action) {
    if (action !== "test") return { ok: false, state: "error", message: "Unsupported action" };
    const as = await req.server.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
    const meta = as.json() as Record<string, unknown>;
    const problems: string[] = [];
    if (as.statusCode !== 200) problems.push("authorization server metadata unavailable");
    if (!(meta.code_challenge_methods_supported as string[] | undefined)?.includes("S256")) problems.push("S256 missing");
    if (!meta.registration_endpoint) problems.push("registration endpoint missing");
    const mcp = mcpResourceOf(deps.config);
    let prm: Record<string, unknown> | null = null;
    try {
      const res = await fetch(new URL("/.well-known/oauth-protected-resource", mcp), { signal: AbortSignal.timeout(5000) });
      prm = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
      if (!prm) problems.push(`MCP metadata answered HTTP ${res.status}`);
    } catch (e) {
      problems.push(`MCP server unreachable at ${new URL(mcp).origin}: ${(e as Error).message}`);
    }
    if (prm && prm.resource !== mcp) problems.push("MCP metadata resource does not match MCP_PUBLIC_URL");
    if (prm && (prm.authorization_servers as string[] | undefined)?.[0] !== issuerOf(deps.config)) problems.push("MCP metadata names a different authorization server");
    return problems.length
      ? { ok: false, state: "error", message: problems.join("; ") }
      : { ok: true, state: "connected", message: "Discovery works. Confirm with a real claude.ai connection.", detail: { issuer: meta.issuer, resource: mcp } };
  },
});
