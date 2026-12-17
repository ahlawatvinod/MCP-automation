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
    const m = input.message;
    if (m.type === "text") {
      body.type = "text";
      body.text = { body: m.text, preview_url: m.previewUrl ?? false };
    } else if (m.type === "template") {
      body.type = "template";
      body.template = { name: m.name, language: { code: m.language }, ...(m.components?.length ? { components: m.components } : {}) };
    } else {
      // Cloud API media by public HTTPS link; Meta fetches it. Caption on all three, filename on documents.
      body.type = m.type;
      body[m.type] = { link: m.link, ...(m.caption ? { caption: m.caption } : {}), ...(m.type === "document" && m.filename ? { filename: m.filename } : {}) };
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

  // --- Phase 16: read-only health, permissions and insights (contract in deps.ts) ----------
  // Field and metric names follow the Graph API as of v24.0. Meta renames and retires insight
  // metrics often (several Page metrics were retired in late 2025, IG `impressions` in v22), so
  // callers pass metric lists and treat per-metric failures as data, not as an outage.

  async inspectToken(creds: MetaCredentials, appAccessToken?: string): Promise<MetaTokenInfo> {
    let granted: string[] = [];
    let declined: string[] = [];
    let permsError: GraphApiError | null = null;
    try {
      const r = await this.client.request<{ data?: { permission: string; status: string }[] }>("GET", "me/permissions", creds.accessToken, undefined, { limit: "200" });
      for (const p of r.data ?? []) (p.status === "granted" ? granted : declined).push(p.permission);
    } catch (e) {
      // Page tokens and some system-user tokens cannot read /me/permissions; debug_token can.
      if (!(e instanceof GraphApiError) || e.kind === "rate_limit" || e.kind === "network" || e.kind === "server") throw e;
      permsError = e;
    }
    if (!appAccessToken) {
      if (permsError) {
        if (permsError.kind === "auth") return { valid: false, granted: [], declined: [], expiresAt: null, type: null, appId: null };
        throw permsError;
      }
      return { valid: true, granted, declined, expiresAt: null, type: null, appId: null };
    }
    // debug_token takes the inspected token as a query parameter (Meta offers no other way);
    // GraphClient errors carry the path only, never the query string.
    const d = await this.client.request<{ data?: { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number; type?: string; app_id?: string; scopes?: string[] } }>(
      "GET",
      "debug_token",
      appAccessToken,
      undefined,
      { input_token: creds.accessToken },
    );
    const info = d.data ?? {};
    if (permsError && Array.isArray(info.scopes)) {
      granted = [...info.scopes];
      declined = [];
    }
    const exp = typeof info.expires_at === "number" && info.expires_at > 0 ? new Date(info.expires_at * 1000).toISOString() : null;
    return { valid: info.is_valid === true, granted, declined, expiresAt: exp, type: info.type ?? null, appId: info.app_id ?? null };
  }

  async getAssetInfo(creds: MetaCredentials, kind: MetaAssetKind, externalId: string): Promise<MetaAssetInfo> {
    const spec = ASSET_SPECS[kind];
    const path = kind === "ad_account" ? actId(externalId) : externalId;
    let r: Record<string, unknown>;
    try {
      r = await this.client.request<Record<string, unknown>>("GET", path, creds.accessToken, undefined, { fields: spec.fields.join(",") });
    } catch (e) {
      // Graph rejects the whole call when one requested field no longer exists (code 100).
      // Retry once with the minimal field set so health still reports something useful.
      if (!(e instanceof GraphApiError) || e.graphCode !== 100 || !spec.minimal) throw e;
      r = await this.client.request<Record<string, unknown>>("GET", path, creds.accessToken, undefined, { fields: spec.minimal.join(",") });
    }
    const fields: Record<string, unknown> = {};
    for (const f of spec.fields) if (f !== "id" && r[f] !== undefined) fields[f] = r[f];
    const nameField = kind === "whatsapp_phone" ? "verified_name" : kind === "instagram_account" ? "username" : "name";
    const name = r[nameField] ?? r.name ?? null;
    return { id: String(r.id ?? externalId), name: name === null ? null : String(name), health: spec.health(r), fields };
  }

  async getAdInsightsDaily(creds: MetaCredentials, adAccountId: string, since: string, until: string): Promise<MetaAdInsightRow[]> {
    type Row = { campaign_id?: string; campaign_name?: string; spend?: string; impressions?: string; clicks?: string; actions?: { action_type: string; value: string }[]; account_currency?: string; date_start?: string };
    const out: MetaAdInsightRow[] = [];
    let after: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.client.request<{ data?: Row[]; paging?: { cursors?: { after?: string }; next?: string } }>(
        "GET",
        `${actId(adAccountId)}/insights`,
        creds.accessToken,
        undefined,
        {
          level: "campaign",
          time_increment: "1",
          time_range: JSON.stringify({ since, until }),
          fields: "campaign_id,campaign_name,spend,impressions,clicks,actions,account_currency,date_start",
          limit: "500",
          ...(after ? { after } : {}),
        },
      );
      for (const row of r.data ?? []) {
        const currency = String(row.account_currency ?? "").toUpperCase();
        out.push({
          campaignId: row.campaign_id ?? null,
          campaignName: row.campaign_name ?? null,
          day: String(row.date_start ?? since),
          currency,
          spendMinor: decimalToMinor(row.spend ?? "0", currencyExponent(currency)),
          impressions: toInt(row.impressions),
          clicks: toInt(row.clicks),
          leads: countLeads(row.actions),
        });
      }
      after = r.paging?.next ? r.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  async getPageInsights(creds: MetaCredentials, pageId: string, metrics: string[], since: string, until: string): Promise<MetaInsightPoint[]> {
    return this.insights(creds, pageId, metrics, since, until, {});
  }

  async getInstagramInsights(creds: MetaCredentials, igUserId: string, metrics: string[], since: string, until: string): Promise<MetaInsightPoint[]> {
    return this.insights(creds, igUserId, metrics, since, until, {});
  }

  /**
   * GET /{id}/insights?metric=a,b&period=day&since&until. Insight paging walks time (previous /
   * next periods), so it is not followed. Each value's end_time closes the daily period; the
   * day reported is the day before end_time's date (Meta's convention for period=day).
   */
  private async insights(creds: MetaCredentials, id: string, metrics: string[], since: string, until: string, extra: Record<string, string>): Promise<MetaInsightPoint[]> {
    if (!metrics.length) return [];
    type Series = { name?: string; period?: string; values?: { value?: unknown; end_time?: string }[] };
    const r = await this.client.request<{ data?: Series[] }>("GET", `${id}/insights`, creds.accessToken, undefined, {
      metric: metrics.join(","),
      period: "day",
      since,
      until,
      ...extra,
    });
    const out: MetaInsightPoint[] = [];
    for (const s of r.data ?? []) {
      if (!s.name || (s.period && s.period !== "day")) continue;
      for (const v of s.values ?? []) {
        if (typeof v.value !== "number" || !Number.isFinite(v.value) || !v.end_time) continue;
        const end = new Date(v.end_time);
        if (Number.isNaN(end.getTime())) continue;
        out.push({ metric: s.name, day: new Date(end.getTime() - 86400_000).toISOString().slice(0, 10), value: v.value });
      }
    }
    return out;
  }

  async verifyApp(appId: string, appSecret: string): Promise<{ id: string; name: string }> {
    // App access token "<app-id>|<app-secret>" goes in the Authorization header only.
    try {
      const r = await this.client.request<{ id: string; name?: string }>("GET", appId, `${appId}|${appSecret}`, undefined, { fields: "id,name" });
      return { id: String(r.id), name: r.name ?? "" };
    } catch (e) {
      if (e instanceof GraphApiError && appSecret.length >= 6 && e.message.includes(appSecret)) {
        throw new GraphApiError(e.message.split(appSecret).join("[redacted]"), e.httpStatus, e.graphCode, e.graphSubcode, e.fbtraceId, e.retryable, e.kind);
      }
      throw e;
    }
  }

  async subscribePageWebhooks(creds: MetaCredentials, pageId: string, fields: string[]): Promise<{ success: boolean }> {
    // WRITE. Needs a Page access token; subscribing the same fields twice is harmless.
    const r = await this.client.request<{ success?: boolean }>("POST", `${pageId}/subscribed_apps`, creds.accessToken, { subscribed_fields: fields.join(",") }, undefined, { idempotent: true });
    return { success: r.success === true };
  }
}

const actId = (id: string) => (id.startsWith("act_") ? id : `act_${id}`);

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/**
 * Currencies Meta counts without a minor unit ("offset 1" in Meta's currency table). Budgets
 * and spend are stored in the same unit Meta uses for budgets, so caps compare like with like.
 */
const ZERO_DECIMAL = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);
export function currencyExponent(currency: string): number {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2;
}

/** "123.456" → minor units without floating-point drift (half-up rounding). */
export function decimalToMinor(value: string, exponent: number): number {
  const m = /^\s*(-?)(\d*)(?:\.(\d*))?\s*$/.exec(String(value));
  if (!m) return 0;
  const [, sign, int = "", frac = ""] = m;
  const digits = (frac + "0".repeat(exponent + 1)).slice(0, exponent + 1);
  let minor = Number(int || "0") * 10 ** exponent + Math.floor(Number(digits) / 10);
  if (Number(digits.slice(-1)) >= 5) minor += 1;
  return sign === "-" ? -minor : minor;
}

/**
 * Leads = "lead" actions (all lead sources, Meta's de-duplicated total) when present, else
 * "onsite_conversion.lead_grouped" (instant forms). Never both, to avoid double counting.
 */
export function countLeads(actions: { action_type: string; value: string }[] | undefined): number {
  const by = new Map((actions ?? []).map((a) => [a.action_type, toInt(a.value)]));
  return by.get("lead") ?? by.get("onsite_conversion.lead_grouped") ?? 0;
}

type Health = MetaAssetInfo["health"];
interface AssetSpec {
  fields: string[];
  minimal?: string[];
  health(r: Record<string, unknown>): Health;
}

/** Ad account_status: 1 active, 2 disabled, 3 unsettled, 7 risk review, 8 pending settlement, 9 grace period, 100 pending closure, 101 closed. */
export function adAccountHealth(status: unknown): Health {
  const s = Number(status);
  if (s === 1 || s === 201) return "ok";
  if (s === 3 || s === 7 || s === 8 || s === 9) return "restricted";
  if (s === 2 || s === 100 || s === 101 || s === 202) return "disabled";
  return "unknown";
}

export const ASSET_SPECS: Record<MetaAssetKind, AssetSpec> = {
  business: { fields: ["id", "name", "verification_status"], minimal: ["id", "name"], health: () => "ok" },
  waba: {
    fields: ["id", "name", "account_review_status", "business_verification_status", "currency", "timezone_id"],
    minimal: ["id", "name"],
    health: (r) => (r.account_review_status === "REJECTED" ? "disabled" : r.account_review_status === "PENDING" ? "restricted" : r.account_review_status === "APPROVED" ? "ok" : "unknown"),
  },
  whatsapp_phone: {
    // messaging_limit_tier and throughput have moved between objects before; the minimal set keeps health working if one disappears.
    fields: ["id", "display_phone_number", "verified_name", "quality_rating", "code_verification_status", "name_status", "messaging_limit_tier", "throughput"],
    minimal: ["id", "display_phone_number", "verified_name", "quality_rating"],
    health: (r) => (r.quality_rating === "RED" || r.quality_rating === "FLAGGED" ? "restricted" : r.quality_rating ? "ok" : "unknown"),
  },
  facebook_page: {
    fields: ["id", "name", "category", "followers_count", "is_published"],
    minimal: ["id", "name"],
    health: (r) => (r.is_published === false ? "restricted" : "ok"),
  },
  instagram_account: { fields: ["id", "username", "followers_count", "media_count"], minimal: ["id", "username"], health: (r) => (r.id ? "ok" : "unknown") },
  ad_account: {
    fields: ["id", "name", "account_status", "disable_reason", "currency", "timezone_name", "amount_spent", "spend_cap"],
    minimal: ["id", "name", "account_status"],
    health: (r) => adAccountHealth(r.account_status),
  },
  lead_form: {
    fields: ["id", "name", "status", "leads_count"],
    minimal: ["id", "name", "status"],
    health: (r) => (r.status === "ACTIVE" ? "ok" : r.status === "ARCHIVED" || r.status === "DELETED" ? "disabled" : r.status ? "restricted" : "unknown"),
  },
};
