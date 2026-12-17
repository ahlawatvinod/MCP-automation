/**
 * Typed HTTP client for the Mikxx API, used by every MCP tool.
 *
 * The MCP server holds no business logic: it forwards calls with a brand-scoped
 * machine key (mkx_mcp_...) or a person's OAuth access token (mko_at_...), so consent, 24-hour windows, templates, rate limits,
 * budgets, isolation and approvals are all enforced by the API, exactly as for
 * the built-in workflow engine and the dashboard.
 */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ApiResult =
  | { kind: "ok"; status: number; data: unknown }
  | { kind: "approval"; status: 202; approvalId: string; data: Record<string, unknown> }
  | { kind: "policy"; status: 422; code: string; message: string; details?: unknown }
  | { kind: "error"; status: number; code: string; message: string; details?: unknown };

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface MeResponse {
  kind: "api_key" | "user";
  id: string;
  name?: string;
  brand_id?: string | null;
  scopes?: string[];
  client_kind?: string;
  /** OAuth tokens (client_kind "oauth"): the person, the grant and the audience the token is bound to. */
  user_id?: string;
  grant_id?: string;
  resource?: string;
  expires_at?: string;
}

export class MikxxClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private mePromise: Promise<MeResponse> | null = null;

  constructor(opts: ClientOptions) {
    if (!opts.baseUrl) throw new Error("MIKXX_API_URL is not set");
    if (!opts.apiKey) throw new Error("MIKXX_API_KEY is not set");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): MikxxClient {
    return new MikxxClient({
      baseUrl: env.MIKXX_API_URL ?? "",
      apiKey: env.MIKXX_API_KEY ?? "",
      timeoutMs: env.MIKXX_API_TIMEOUT_MS ? Number(env.MIKXX_API_TIMEOUT_MS) : undefined,
    });
  }

  /** Who the key belongs to. Cached; a failed lookup is retried on the next call. */
  async me(): Promise<MeResponse> {
    if (!this.mePromise) {
      this.mePromise = this.request("GET", "/v1/me").then((r) => {
        if (r.kind !== "ok") throw new Error(`Cannot identify API key: ${"message" in r ? r.message : "unknown error"}`);
        return r.data as MeResponse;
      });
      this.mePromise.catch(() => {
        this.mePromise = null;
      });
    }
    return this.mePromise;
  }

  /** GET /v1/me returning the raw result (for the HTTP transport's auth check); caches identity on success. */
  async identify(): Promise<ApiResult> {
    const r = await this.request("GET", "/v1/me");
    if (r.kind === "ok") this.mePromise = Promise.resolve(r.data as MeResponse);
    return r;
  }

  /** The brand this key is scoped to. MCP tools never take a brand id from the model. */
  async brandId(): Promise<string> {
    const me = await this.me();
    if (me.kind !== "api_key" || !me.brand_id) throw new Error("The MCP key must be a brand-scoped machine key (mkx_mcp_...) or OAuth token");
    return me.brand_id;
  }

  async request(method: HttpMethod, path: string, opts: { body?: unknown; query?: Record<string, unknown> } = {}): Promise<ApiResult> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: "application/json",
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = (e as Error).name === "AbortError";
      return {
        kind: "error",
        status: 0,
        code: aborted ? "timeout" : "network_error",
        message: aborted ? `Mikxx API did not answer within ${this.timeoutMs} ms` : `Cannot reach the Mikxx API: ${(e as Error).message}`,
      };
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 500) };
      }
    }
    return mapResponse(res.status, body);
  }
}

export function mapResponse(status: number, body: unknown): ApiResult {
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (status === 202 && obj.approval_required === true && typeof obj.approval_id === "string") {
    return { kind: "approval", status: 202, approvalId: obj.approval_id, data: obj };
  }
  if (status >= 200 && status < 300) return { kind: "ok", status, data: body ?? {} };

  const err = (obj.error && typeof obj.error === "object" ? obj.error : {}) as Record<string, unknown>;
  const code = typeof err.code === "string" ? err.code : status === 404 ? "not_found" : `http_${status}`;
  const message = typeof err.message === "string" ? err.message : `Mikxx API returned HTTP ${status}`;
  if (status === 422 && code.startsWith("policy.")) {
    return { kind: "policy", status: 422, code: code.slice("policy.".length), message, details: err.details };
  }
  return { kind: "error", status, code, message, details: err.details };
}
