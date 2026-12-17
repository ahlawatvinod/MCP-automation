import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { MACHINE_GRANTABLE } from "@mikxx/core";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MikxxClient, type MeResponse } from "./client.ts";
import { createMcpServer, SERVER_INFO } from "./server.ts";

/**
 * Remote MCP endpoint (Streamable HTTP, stateless, JSON responses) for claude.ai custom
 * connectors, Claude Desktop, Claude Code and other remote clients. POST /mcp accepts either
 *
 * - a brand's static MCP key: `Authorization: Bearer mkx_mcp_...` (shared by whoever holds it), or
 * - an OAuth access token: `Authorization: Bearer mko_at_...`, issued by the Mikxx API to one
 *   person for one brand after consent, audience-bound to this server's URL (RFC 8707).
 *
 * The bearer is checked against the API (GET /v1/me) and forwarded on every API call, so each
 * MCP request is scoped to exactly one brand and the caller's scopes. A validated bearer is
 * cached for at most 30 s, so revocation takes effect within 30 s here (immediately at the API).
 * Unauthenticated requests get 401 with a WWW-Authenticate header pointing at this server's
 * protected resource metadata (RFC 9728), which is what starts Claude's OAuth sign-in.
 */
export interface HttpServerOptions {
  apiUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** How long a validated bearer is trusted before /v1/me is asked again (capped at 30 s). */
  keyCacheMs?: number;
  maxBodyBytes?: number;
  /** Public URL of this endpoint, e.g. https://mcp.mikxx.com/mcp: the OAuth resource and token audience. */
  publicUrl?: string;
  /** OAuth issuer named in the resource metadata. Default: discovered from the API's metadata. */
  issuer?: string;
  /** Scopes advertised in metadata and 401 challenges. Default: every machine-grantable permission. */
  scopes?: readonly string[];
}

const MAX_CACHE_MS = 30_000;
const QUERY_CREDENTIALS = ["access_token", "token", "api_key", "apikey", "key", "authorization", "bearer"];

interface CachedKey {
  client: MikxxClient;
  me: MeResponse;
  until: number;
}

type AuthResult = { ok: true; key: CachedKey } | { ok: false; status: number; message: string; tokenSent: boolean };

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const rpcError = (res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) =>
  json(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);

/** RFC 8707 canonical form: lowercase scheme and host, no default port, no trailing slash. */
export function canonicalUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const port = u.port && !((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) ? `:${u.port}` : "";
    return `${u.protocol}//${u.hostname.toLowerCase()}${port}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return null;
  }
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createHttpServer(opts: HttpServerOptions): Server {
  const keyCacheMs = Math.min(opts.keyCacheMs ?? MAX_CACHE_MS, MAX_CACHE_MS);
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const fetchImpl = opts.fetch ?? fetch;
  const resource = canonicalUrl(opts.publicUrl ?? "http://localhost:8790/mcp");
  if (!resource) throw new Error("MCP_PUBLIC_URL is not a valid URL");
  const origin = new URL(resource).origin;
  const resourcePath = new URL(resource).pathname;
  const prmUrl = `${origin}/.well-known/oauth-protected-resource`;
  const scopes = [...(opts.scopes ?? MACHINE_GRANTABLE)];
  const keys = new Map<string, CachedKey>();

  // The issuer is the API's public URL. Ask the API once (its metadata names it) unless configured.
  let issuerCache: { value: string; until: number } | null = opts.issuer ? { value: opts.issuer.replace(/\/+$/, ""), until: Infinity } : null;
  async function issuer(): Promise<string> {
    if (issuerCache && issuerCache.until > Date.now()) return issuerCache.value;
    try {
      const res = await fetchImpl(`${opts.apiUrl.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(5000) });
      const meta = (await res.json()) as { issuer?: string };
      if (res.ok && typeof meta.issuer === "string") {
        issuerCache = { value: meta.issuer, until: Date.now() + 300_000 };
        return meta.issuer;
      }
    } catch {
      // fall through
    }
    return opts.apiUrl.replace(/\/+$/, "");
  }

  function challenge(tokenSent: boolean): Record<string, string> {
    const parts = [...(tokenSent ? ['error="invalid_token"'] : []), `resource_metadata="${prmUrl}"`, `scope="${scopes.join(" ")}"`];
    return { "www-authenticate": `Bearer ${parts.join(", ")}` };
  }

  async function authenticate(req: IncomingMessage): Promise<AuthResult> {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (!m) return { ok: false, status: 401, tokenSent: false, message: "Sign in (OAuth) or send the brand's Mikxx MCP key as Authorization: Bearer mkx_mcp_..." };
    const token = m[1]!;
    const oauth = token.startsWith("mko_at_");
    if (!oauth && !token.startsWith("mkx_")) return { ok: false, status: 401, tokenSent: true, message: "Unknown credential type" };
    const hash = createHash("sha256").update(token).digest("hex");
    const cached = keys.get(hash);
    if (cached && cached.until > Date.now()) return { ok: true, key: cached };
    keys.delete(hash);

    const client = new MikxxClient({ baseUrl: opts.apiUrl, apiKey: token, fetch: opts.fetch, timeoutMs: opts.timeoutMs });
    const r = await client.identify();
    if (r.kind !== "ok") {
      if (r.status === 401 || r.status === 403) return { ok: false, status: 401, tokenSent: true, message: oauth ? "Invalid, expired or revoked access token" : "Invalid or revoked Mikxx key" };
      return { ok: false, status: 502, tokenSent: true, message: `Mikxx API unavailable (${"code" in r ? r.code : r.kind})` };
    }
    const me = r.data as MeResponse;
    if (oauth) {
      if (me.kind !== "api_key" || me.client_kind !== "oauth" || !me.brand_id) return { ok: false, status: 401, tokenSent: true, message: "Not an OAuth access token" };
      // Audience check (RFC 8707): the token must have been issued for this server.
      if (canonicalUrl(me.resource) !== resource) return { ok: false, status: 401, tokenSent: true, message: "Access token was issued for a different resource" };
    } else if (me.kind !== "api_key" || !me.brand_id || me.client_kind !== "mcp") {
      return { ok: false, status: 401, tokenSent: true, message: "Only brand-scoped MCP keys (client kind mcp) may use this endpoint" };
    }
    const expiry = me.expires_at ? Date.parse(me.expires_at) : Infinity;
    const key = { client, me, until: Math.min(Date.now() + keyCacheMs, expiry) };
    if (keys.size > 1000) keys.clear();
    keys.set(hash, key);
    return { ok: true, key };
  }

  async function protectedResourceMetadata() {
    return {
      resource,
      authorization_servers: [await issuer()],
      scopes_supported: scopes,
      bearer_methods_supported: ["header"],
      resource_name: "Mikxx",
    };
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/healthz" && req.method === "GET") {
        return json(res, 200, { ok: true, service: "mikxx-mcp", version: SERVER_INFO.version });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === `/.well-known/oauth-protected-resource${resourcePath}`) {
        if (req.method !== "GET") return json(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return json(res, 200, await protectedResourceMetadata(), { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
      }
      if (url.pathname !== "/mcp") return json(res, 404, { error: { code: "not_found", message: "Not found" } });
      if (req.method !== "POST") {
        // Stateless server: no standalone SSE stream (GET) and no sessions to delete (DELETE).
        return rpcError(res, 405, -32000, "Method not allowed: use POST", { allow: "POST" });
      }
      // Credentials belong in the Authorization header only; never accept them from the URL (logs, history).
      if (QUERY_CREDENTIALS.some((k) => url.searchParams.has(k))) {
        return rpcError(res, 400, -32600, "Credentials in the query string are not accepted; use the Authorization header");
      }
      const auth = await authenticate(req);
      if (!auth.ok) return rpcError(res, auth.status, -32001, auth.message, auth.status === 401 ? challenge(auth.tokenSent) : {});

      let body: unknown;
      try {
        body = JSON.parse(await readBody(req, maxBody));
      } catch (e) {
        const status = (e as { status?: number }).status ?? 400;
        return rpcError(res, status, -32700, status === 413 ? "Request body too large" : "Parse error");
      }

      const server = createMcpServer(auth.key.client);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal error");
      process.stderr.write(`mikxx-mcp http: ${(e as Error).stack ?? e}\n`);
    }
  });
}

/**
 * Run directly: MIKXX_API_URL=http://api:8080 MCP_PUBLIC_URL=https://mcp.mikxx.com/mcp MCP_PORT=8790 tsx apps/mcp/src/http.ts
 * Optional: MIKXX_OAUTH_ISSUER (default: the issuer the API's metadata names), MCP_KEY_CACHE_MS (≤ 30000).
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiUrl = process.env.MIKXX_API_URL;
  if (!apiUrl) {
    process.stderr.write("MIKXX_API_URL is not set\n");
    process.exit(1);
  }
  const port = Number(process.env.MCP_PORT ?? process.env.PORT ?? 8790);
  const host = process.env.MCP_BIND_HOST ?? "0.0.0.0"; // MCP_HOST is the public hostname (Caddy), not a bind address
  const server = createHttpServer({
    apiUrl,
    publicUrl: process.env.MCP_PUBLIC_URL ?? `http://localhost:${port}/mcp`,
    issuer: process.env.MIKXX_OAUTH_ISSUER || undefined,
    keyCacheMs: process.env.MCP_KEY_CACHE_MS ? Number(process.env.MCP_KEY_CACHE_MS) : undefined,
  });
  server.listen(port, host, () => process.stderr.write(`mikxx-mcp: Streamable HTTP on http://${host}:${port}/mcp\n`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
