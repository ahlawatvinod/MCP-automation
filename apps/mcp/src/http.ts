import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MikxxClient, type MeResponse } from "./client.ts";
import { createMcpServer, SERVER_INFO } from "./server.ts";

/**
 * Remote MCP endpoint (Streamable HTTP, stateless) for claude.ai custom connectors and other
 * remote clients. POST /mcp with `Authorization: Bearer mkx_mcp_...`: the bearer token IS the
 * brand's MCP key. It is checked against the API (/v1/me) and forwarded on every API call, so
 * each MCP request is scoped to exactly one brand and limited to that key's scopes.
 */
export interface HttpServerOptions {
  apiUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** How long a validated key is trusted before /v1/me is asked again. */
  keyCacheMs?: number;
  maxBodyBytes?: number;
}

interface CachedKey {
  client: MikxxClient;
  me: MeResponse;
  until: number;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const rpcError = (res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) =>
  json(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);

const AUTH_HEADER = { "www-authenticate": 'Bearer realm="mikxx", error="invalid_token"' };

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
  const keyCacheMs = opts.keyCacheMs ?? 60_000;
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const keys = new Map<string, CachedKey>();

  async function authenticate(req: IncomingMessage): Promise<{ ok: true; key: CachedKey } | { ok: false; status: number; message: string }> {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (!m || !m[1]!.startsWith("mkx_")) return { ok: false, status: 401, message: "Send the brand's Mikxx MCP key as Authorization: Bearer mkx_..." };
    const token = m[1]!;
    const hash = createHash("sha256").update(token).digest("hex");
    const cached = keys.get(hash);
    if (cached && cached.until > Date.now()) return { ok: true, key: cached };
    keys.delete(hash);

    const client = new MikxxClient({ baseUrl: opts.apiUrl, apiKey: token, fetch: opts.fetch, timeoutMs: opts.timeoutMs });
    const r = await client.identify();
    if (r.kind !== "ok") {
      if (r.status === 401 || r.status === 403) return { ok: false, status: 401, message: "Invalid or revoked Mikxx key" };
      return { ok: false, status: 502, message: `Mikxx API unavailable (${"code" in r ? r.code : r.kind})` };
    }
    const me = r.data as MeResponse;
    if (me.kind !== "api_key" || !me.brand_id || me.client_kind !== "mcp") {
      return { ok: false, status: 401, message: "Only brand-scoped MCP keys (client kind mcp) may use this endpoint" };
    }
    const key = { client, me, until: Date.now() + keyCacheMs };
    if (keys.size > 1000) keys.clear();
    keys.set(hash, key);
    return { ok: true, key };
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/healthz" && req.method === "GET") {
        return json(res, 200, { ok: true, service: "mikxx-mcp", version: SERVER_INFO.version });
      }
      if (url.pathname !== "/mcp") return json(res, 404, { error: { code: "not_found", message: "Not found" } });
      if (req.method !== "POST") {
        // Stateless server: no standalone SSE stream (GET) and no sessions to delete (DELETE).
        return rpcError(res, 405, -32000, "Method not allowed: use POST", { allow: "POST" });
      }
      const auth = await authenticate(req);
      if (!auth.ok) return rpcError(res, auth.status, -32001, auth.message, auth.status === 401 ? AUTH_HEADER : {});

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

/** Run directly: MIKXX_API_URL=https://api.example.com MCP_PORT=8790 tsx apps/mcp/src/http.ts */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiUrl = process.env.MIKXX_API_URL;
  if (!apiUrl) {
    process.stderr.write("MIKXX_API_URL is not set\n");
    process.exit(1);
  }
  const port = Number(process.env.MCP_PORT ?? process.env.PORT ?? 8790);
  const host = process.env.MCP_BIND_HOST ?? "0.0.0.0"; // MCP_HOST is the public hostname (Caddy), not a bind address
  const server = createHttpServer({ apiUrl });
  server.listen(port, host, () => process.stderr.write(`mikxx-mcp: Streamable HTTP on http://${host}:${port}/mcp\n`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
