import type { MetaAdInsightRow, MetaAssetInfo, MetaAssetKind, MetaCredentials, MetaGateway, MetaInsightPoint, MetaTokenInfo, WhatsAppSendInput } from "../../deps.ts";

/**
 * Real Meta Graph API client (WhatsApp Cloud API, Pages, Instagram, Marketing API, Lead Ads).
 * Plain fetch, no SDK. Retries 429/5xx and Graph "transient" errors with exponential backoff.
 * Tokens travel only in the Authorization header and are never included in errors or logs.
 */
export class GraphApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly graphCode: number | null,
    readonly graphSubcode: number | null,
    readonly fbtraceId: string | null,
    readonly retryable: boolean,
    readonly kind: "auth" | "rate_limit" | "permission" | "invalid_request" | "policy" | "server" | "network",
  ) {
    super(message);
    this.name = "GraphApiError";
  }
}

export interface GraphClientOptions {
  baseUrl: string; // https://graph.facebook.com
  version: string; // v24.0
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface GraphErrorBody {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string; is_transient?: boolean };
}

// Graph codes: 4/17/32/613/80000-80014 rate limits; 190 token invalid; 10/200-299 permission;
// 131047 re-engagement (24h window); 131026 undeliverable; 368 policy block.
function classify(status: number, code: number | null, transient: boolean): { kind: GraphApiError["kind"]; retryable: boolean } {
  if (code === 4 || code === 17 || code === 32 || code === 613 || (code !== null && code >= 80000 && code <= 80014) || status === 429) {
    return { kind: "rate_limit", retryable: true };
  }
  if (code === 190 || status === 401) return { kind: "auth", retryable: false };
  if (code === 10 || (code !== null && code >= 200 && code <= 299) || status === 403) return { kind: "permission", retryable: false };
  if (code === 368 || code === 131047 || code === 131026) return { kind: "policy", retryable: false };
  if (status >= 500 || transient || code === 1 || code === 2) return { kind: "server", retryable: true };
  return { kind: "invalid_request", retryable: false };
}

export class GraphClient {
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  constructor(private o: GraphClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  url(path: string): string {
    return `${this.o.baseUrl.replace(/\/$/, "")}/${this.o.version}/${path.replace(/^\//, "")}`;
  }

  /**
   * Retry policy: GETs and idempotent updates retry rate limits, 5xx, transient errors and
   * network failures. Creating POSTs (send a message, publish, create) retry only when Meta
   * rejected the call before processing it (rate limits): after a 5xx or a dropped connection
   * the outcome is unknown, and retrying could send a customer the same message twice.
   */
  async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    token: string,
    body?: Record<string, unknown>,
    query?: Record<string, string>,
    opts: { idempotent?: boolean } = {},
  ): Promise<T> {
    const idempotent = opts.idempotent ?? method === "GET";
    const maxRetries = this.o.maxRetries ?? 3;
    const base = this.o.baseDelayMs ?? 500;
    const u = new URL(this.url(path));
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(u, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 15000),
        });
      } catch (e) {
        if (idempotent && attempt < maxRetries) {
          await this.sleep(base * 2 ** attempt);
          continue;
        }
        const note = idempotent ? "" : " (outcome unknown; not retried to avoid duplicates)";
        throw new GraphApiError(`Network error calling Graph ${method} ${path}: ${(e as Error).name}${note}`, 0, null, null, null, idempotent, "network");
      }
      const text = await res.text();
      let json: unknown = undefined;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text.slice(0, 200) };
      }
      if (res.ok) return json as T;

      const err = (json as GraphErrorBody).error ?? {};
      const code = typeof err.code === "number" ? err.code : null;
      const c = classify(res.status, code, Boolean(err.is_transient));
      const kind = c.kind;
      const retryable = c.retryable && (idempotent || kind === "rate_limit");
      if (retryable && attempt < maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : base * 2 ** attempt);
        continue;
      }
      throw new GraphApiError(
        `Graph ${method} ${path} failed (${res.status}${code !== null ? `, code ${code}` : ""}): ${err.message ?? "unknown error"}`,
        res.status,
        code,
        typeof err.error_subcode === "number" ? err.error_subcode : null,
        err.fbtrace_id ?? null,
        retryable,
        kind,
      );
    }
  }
}

/** Meta budgets for most currencies are in the account's minor unit (paise for INR). */
const toGraphBudget = (minor: number) => String(Math.round(minor));

export class GraphMetaGateway implements MetaGateway {
  readonly client: GraphClient;
  constructor(opts: GraphClientOptions) {
    this.client = new GraphClient(opts);
  }

  async sendWhatsApp(creds: MetaCredentials, input: WhatsAppSendInput): Promise<{ messageId: string }> {
    const to = input.to.replace(/^\+/, "");
    const body: Record<string, unknown> = { messaging_product: "whatsapp", recipient_type: "individual", to };
    if (input.message.type === "text") {
      body.type = "text";
      body.text = { body: input.message.text, preview_url: input.message.previewUrl ?? false };
    } else {
      body.type = "template";
      body.template = { name: input.message.name, language: { code: input.message.language }, ...(input.message.components?.length ? { components: input.message.components } : {}) };
    }
    const r = await this.client.request<{ messages?: { id: string }[] }>("POST", `${input.phoneNumberId}/messages`, creds.accessToken, body);
    const id = r.messages?.[0]?.id;
    if (!id) throw new GraphApiError("Graph send returned no message id", 200, null, null, null, false, "server");
    return { messageId: id };
  }

  async listTemplates(creds: MetaCredentials, wabaId: string) {
    const out: { name: string; language: string; category: string; status: string; id: string; components: unknown[] }[] = [];
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.client.request<{ data: typeof out; paging?: { cursors?: { after?: string }; next?: string } }>(
        "GET",
        `${wabaId}/message_templates`,
        creds.accessToken,
        undefined,
        { fields: "name,language,category,status,id,components", limit: "100", ...(after ? { after } : {}) },
      );
      out.push(...(r.data ?? []));
      after = r.paging?.next ? r.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  async submitTemplate(creds: MetaCredentials, wabaId: string, t: { name: string; language: string; category: string; components: unknown[] }) {
    const r = await this.client.request<{ id: string; status: string }>("POST", `${wabaId}/message_templates`, creds.accessToken, {
      name: t.name,
      language: t.language,
      category: t.category,
      components: t.components,
    });
    return { id: r.id, status: r.status ?? "PENDING" };
  }

  async publishPagePost(creds: MetaCredentials, pageId: string, post: { message: string; link?: string }) {
    return this.client.request<{ id: string }>("POST", `${pageId}/feed`, creds.accessToken, { message: post.message, ...(post.link ? { link: post.link } : {}) });
  }

  async publishInstagramImage(creds: MetaCredentials, igUserId: string, post: { imageUrl: string; caption: string }) {
    const container = await this.client.request<{ id: string }>("POST", `${igUserId}/media`, creds.accessToken, { image_url: post.imageUrl, caption: post.caption });
    return this.client.request<{ id: string }>("POST", `${igUserId}/media_publish`, creds.accessToken, { creation_id: container.id });
  }

  async createPausedAdCampaign(creds: MetaCredentials, adAccountId: string, c: { name: string; objective: string; dailyBudgetMinor: number }) {
    const acct = adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
    // status is hard-coded PAUSED: spending only starts through the approved ads.activate action.
    return this.client.request<{ id: string }>("POST", `${acct}/campaigns`, creds.accessToken, {
      name: c.name,
      objective: c.objective,
      status: "PAUSED",
      special_ad_categories: [],
      daily_budget: toGraphBudget(c.dailyBudgetMinor),
    });
  }

  async updateAdCampaign(creds: MetaCredentials, campaignId: string, update: { dailyBudgetMinor?: number; status?: "ACTIVE" | "PAUSED" }) {
    const body: Record<string, unknown> = {};
    if (update.dailyBudgetMinor !== undefined) body.daily_budget = toGraphBudget(update.dailyBudgetMinor);
    if (update.status) body.status = update.status;
    const r = await this.client.request<{ success?: boolean }>("POST", campaignId, creds.accessToken, body, undefined, { idempotent: true });
    return { success: r.success !== false };
  }

  async getLead(creds: MetaCredentials, leadId: string) {
    return this.client.request<{ id: string; created_time: string; field_data: { name: string; values: string[] }[]; form_id?: string }>(
      "GET",
      leadId,
      creds.accessToken,
      undefined,
      { fields: "id,created_time,field_data,form_id" },
    );
  }

  async whoAmI(creds: MetaCredentials) {
    return this.client.request<{ id: string; name?: string }>("GET", "me", creds.accessToken, undefined, { fields: "id,name" });
  }

  // Phase 16 read-only methods: contract in deps.ts. Real Graph calls are implemented below
  // by the Meta sync work; until then they fail loudly instead of pretending.
  async inspectToken(_creds: MetaCredentials, _appAccessToken?: string): Promise<MetaTokenInfo> {
    throw notImplemented("inspectToken");
  }
  async getAssetInfo(_creds: MetaCredentials, _kind: MetaAssetKind, _externalId: string): Promise<MetaAssetInfo> {
    throw notImplemented("getAssetInfo");
  }
  async getAdInsightsDaily(_creds: MetaCredentials, _adAccountId: string, _since: string, _until: string): Promise<MetaAdInsightRow[]> {
    throw notImplemented("getAdInsightsDaily");
  }
  async getPageInsights(_creds: MetaCredentials, _pageId: string, _metrics: string[], _since: string, _until: string): Promise<MetaInsightPoint[]> {
    throw notImplemented("getPageInsights");
  }
  async getInstagramInsights(_creds: MetaCredentials, _igUserId: string, _metrics: string[], _since: string, _until: string): Promise<MetaInsightPoint[]> {
    throw notImplemented("getInstagramInsights");
  }
  async verifyApp(_appId: string, _appSecret: string): Promise<{ id: string; name: string }> {
    throw notImplemented("verifyApp");
  }
  async subscribePageWebhooks(_creds: MetaCredentials, _pageId: string, _fields: string[]): Promise<{ success: boolean }> {
    throw notImplemented("subscribePageWebhooks");
  }
}

function notImplemented(method: string): GraphApiError {
  return new GraphApiError(`MetaGateway.${method} is not implemented yet`, 0, null, null, null, false, "invalid_request");
}
