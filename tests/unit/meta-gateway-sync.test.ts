/**
 * Phase 16 read-only Graph calls with a scripted fetch. Proves the requests we build (paths,
 * params, auth header), paging, currency conversion and health mapping. It does NOT prove
 * Meta accepts these field/metric names: nothing here reaches graph.facebook.com.
 */
import { describe, expect, it } from "vitest";
import { adAccountHealth, countLeads, currencyExponent, decimalToMinor, GraphApiError, GraphMetaGateway } from "../../apps/api/src/integrations/meta/gateway.ts";

const TOKEN = "EAAG-sync-test-token-never-in-urls";
interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  body: unknown;
}

function scripted(responses: ((u: URL) => { status?: number; body: unknown })[]) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const next = responses.shift();
    if (!next) return new Response(JSON.stringify({ error: { message: "unscripted", code: 1 } }), { status: 500 });
    const r = next(url);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const gw = new GraphMetaGateway({ baseUrl: "https://graph.test", version: "v24.0", maxRetries: 2, baseDelayMs: 1, fetchImpl, sleep: async () => undefined });
  return { gw, seen };
}
const creds = { accessToken: TOKEN };
const err = (code: number, message = "boom", status = 400) => ({ status, body: { error: { message, type: "OAuthException", code, fbtrace_id: "T" } } });

describe("currency and lead helpers", () => {
  it("converts decimal strings to minor units without float drift", () => {
    expect(decimalToMinor("123.45", 2)).toBe(12345);
    expect(decimalToMinor("0.1", 2)).toBe(10);
    expect(decimalToMinor("19.999", 2)).toBe(2000);
    expect(decimalToMinor("1500", 0)).toBe(1500);
    expect(decimalToMinor("1500.6", 0)).toBe(1501);
    expect(decimalToMinor("", 2)).toBe(0);
    expect(decimalToMinor("abc", 2)).toBe(0);
  });
  it("uses Meta's zero-decimal currencies", () => {
    expect(currencyExponent("INR")).toBe(2);
    expect(currencyExponent("usd")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("KRW")).toBe(0);
  });
  it("counts leads once: 'lead' wins over the instant-form action", () => {
    expect(countLeads([{ action_type: "lead", value: "4" }, { action_type: "onsite_conversion.lead_grouped", value: "3" }])).toBe(4);
    expect(countLeads([{ action_type: "onsite_conversion.lead_grouped", value: "3" }, { action_type: "link_click", value: "9" }])).toBe(3);
    expect(countLeads(undefined)).toBe(0);
  });
  it("maps ad account_status to health", () => {
    expect(adAccountHealth(1)).toBe("ok");
    expect(adAccountHealth(2)).toBe("disabled");
    expect(adAccountHealth(3)).toBe("restricted");
    expect(adAccountHealth(7)).toBe("restricted");
    expect(adAccountHealth(9)).toBe("restricted");
    expect(adAccountHealth(101)).toBe("disabled");
    expect(adAccountHealth(undefined)).toBe("unknown");
  });
});

describe("getAdInsightsDaily", () => {
  it("asks for daily campaign insights, follows cursor paging and converts spend", async () => {
    const { gw, seen } = scripted([
      () => ({
        body: {
          data: [
            { campaign_id: "c1", campaign_name: "One", spend: "120.50", impressions: "1000", clicks: "25", actions: [{ action_type: "lead", value: "2" }], account_currency: "INR", date_start: "2026-12-14" },
          ],
          paging: { cursors: { after: "CUR1" }, next: "https://graph.test/next" },
        },
      }),
      () => ({ body: { data: [{ campaign_id: "c2", campaign_name: "Two", spend: "300", impressions: "10", clicks: "1", account_currency: "JPY", date_start: "2026-12-15" }], paging: { cursors: { after: "CUR2" } } } }),
    ]);
    const rows = await gw.getAdInsightsDaily(creds, "123", "2026-12-14", "2026-12-17");
    expect(rows).toEqual([
      { campaignId: "c1", campaignName: "One", day: "2026-12-14", currency: "INR", spendMinor: 12050, impressions: 1000, clicks: 25, leads: 2 },
      { campaignId: "c2", campaignName: "Two", day: "2026-12-15", currency: "JPY", spendMinor: 300, impressions: 10, clicks: 1, leads: 0 },
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.url.pathname).toBe("/v24.0/act_123/insights");
    const q = seen[0]!.url.searchParams;
    expect(q.get("level")).toBe("campaign");
    expect(q.get("time_increment")).toBe("1");
    expect(JSON.parse(q.get("time_range")!)).toEqual({ since: "2026-12-14", until: "2026-12-17" });
    expect(q.get("fields")).toBe("campaign_id,campaign_name,spend,impressions,clicks,actions,account_currency,date_start");
    expect(seen[1]!.url.searchParams.get("after")).toBe("CUR1");
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${TOKEN}`);
      expect(s.url.toString()).not.toContain(TOKEN);
      expect(s.method).toBe("GET");
    }
  });

  it("keeps an act_ prefix as is and retries a rate limit", async () => {
    const { gw, seen } = scripted([() => err(17, "User request limit reached"), () => ({ body: { data: [] } })]);
    expect(await gw.getAdInsightsDaily(creds, "act_9", "2026-12-01", "2026-12-02")).toEqual([]);
    expect(seen.map((s) => s.url.pathname)).toEqual(["/v24.0/act_9/insights", "/v24.0/act_9/insights"]);
  });

  it("classifies an expired token as a non-retryable auth error without the token in the message", async () => {
    const { gw, seen } = scripted([() => err(190, "Error validating access token", 401)]);
    const e = await gw.getAdInsightsDaily(creds, "1", "2026-12-01", "2026-12-02").catch((x) => x);
    expect(e).toBeInstanceOf(GraphApiError);
    expect(e.kind).toBe("auth");
    expect(e.retryable).toBe(false);
    expect(e.message).not.toContain(TOKEN);
    expect(seen).toHaveLength(1);
  });
});

describe("getAssetInfo", () => {
  it("reads an ad account with act_ prefix and maps account_status", async () => {
    const { gw, seen } = scripted([() => ({ body: { id: "act_5", name: "Main", account_status: 3, disable_reason: 0, currency: "INR", timezone_name: "Asia/Kolkata", amount_spent: "1000", spend_cap: "0" } })]);
    const a = await gw.getAssetInfo(creds, "ad_account", "5");
    expect(seen[0]!.url.pathname).toBe("/v24.0/act_5");
    expect(seen[0]!.url.searchParams.get("fields")).toBe("id,name,account_status,disable_reason,currency,timezone_name,amount_spent,spend_cap");
    expect(a).toEqual({ id: "act_5", name: "Main", health: "restricted", fields: { name: "Main", account_status: 3, disable_reason: 0, currency: "INR", timezone_name: "Asia/Kolkata", amount_spent: "1000", spend_cap: "0" } });
  });

  it("maps WhatsApp phone quality and WABA review state", async () => {
    const { gw } = scripted([
      () => ({ body: { id: "p1", display_phone_number: "+91 98", verified_name: "Mikxx", quality_rating: "RED" } }),
      () => ({ body: { id: "w1", name: "WABA", account_review_status: "REJECTED" } }),
      () => ({ body: { id: "w2", name: "WABA", account_review_status: "APPROVED" } }),
      () => ({ body: { id: "pg", name: "Page", is_published: false } }),
      () => ({ body: { id: "f1", name: "Form", status: "ARCHIVED" } }),
    ]);
    const phone = await gw.getAssetInfo(creds, "whatsapp_phone", "p1");
    expect(phone).toMatchObject({ name: "Mikxx", health: "restricted" });
    expect((await gw.getAssetInfo(creds, "waba", "w1")).health).toBe("disabled");
    expect((await gw.getAssetInfo(creds, "waba", "w2")).health).toBe("ok");
    expect((await gw.getAssetInfo(creds, "facebook_page", "pg")).health).toBe("restricted");
    expect((await gw.getAssetInfo(creds, "lead_form", "f1")).health).toBe("disabled");
  });

  it("falls back to the minimal field set when Meta rejects a field (code 100)", async () => {
    const { gw, seen } = scripted([() => err(100, "Tried accessing nonexisting field (messaging_limit_tier)"), () => ({ body: { id: "p1", display_phone_number: "+1", verified_name: "X", quality_rating: "GREEN" } })]);
    const a = await gw.getAssetInfo(creds, "whatsapp_phone", "p1");
    expect(a.health).toBe("ok");
    expect(seen[1]!.url.searchParams.get("fields")).toBe("id,display_phone_number,verified_name,quality_rating");
  });

  it("does not hide permission errors", async () => {
    const { gw } = scripted([() => err(200, "Permissions error", 403)]);
    await expect(gw.getAssetInfo(creds, "instagram_account", "ig")).rejects.toMatchObject({ kind: "permission" });
  });
});

describe("inspectToken", () => {
  it("splits granted and declined permissions from /me/permissions", async () => {
    const { gw, seen } = scripted([() => ({ body: { data: [{ permission: "ads_read", status: "granted" }, { permission: "read_insights", status: "declined" }] } })]);
    expect(await gw.inspectToken(creds)).toEqual({ valid: true, granted: ["ads_read"], declined: ["read_insights"], expiresAt: null, type: null, appId: null });
    expect(seen[0]!.url.pathname).toBe("/v24.0/me/permissions");
  });

  it("uses debug_token with the app token in the header; 0 expiry means never", async () => {
    const { gw, seen } = scripted([
      () => ({ body: { data: [{ permission: "ads_read", status: "granted" }] } }),
      () => ({ body: { data: { is_valid: true, expires_at: 0, type: "SYSTEM_USER", app_id: "42", scopes: ["ads_read"] } } }),
    ]);
    const info = await gw.inspectToken(creds, "42|app-secret-value");
    expect(info).toEqual({ valid: true, granted: ["ads_read"], declined: [], expiresAt: null, type: "SYSTEM_USER", appId: "42" });
    expect(seen[1]!.url.pathname).toBe("/v24.0/debug_token");
    expect(seen[1]!.auth).toBe("Bearer 42|app-secret-value");
    // debug_token has no other way to receive the inspected token; the app secret never goes in a URL.
    expect(seen[1]!.url.searchParams.get("input_token")).toBe(TOKEN);
    expect(seen[1]!.url.toString()).not.toContain("app-secret-value");
  });

  it("takes scopes from debug_token when /me/permissions is not readable (page tokens)", async () => {
    const { gw } = scripted([() => err(100, "Unsupported get request"), () => ({ body: { data: { is_valid: true, expires_at: 1798761600, type: "PAGE", app_id: "42", scopes: ["pages_read_engagement"] } } })]);
    const info = await gw.inspectToken(creds, "42|s3cret-app");
    expect(info).toMatchObject({ valid: true, granted: ["pages_read_engagement"], type: "PAGE", expiresAt: new Date(1798761600 * 1000).toISOString() });
  });

  it("reports an invalid token as valid=false when no app token is available", async () => {
    const { gw } = scripted([() => err(190, "Session has expired", 401)]);
    expect(await gw.inspectToken(creds)).toMatchObject({ valid: false, granted: [] });
  });
});

describe("page and Instagram insights", () => {
  it("flattens daily values to the day before end_time and skips non-numeric values", async () => {
    const { gw, seen } = scripted([
      () => ({
        body: {
          data: [
            { name: "page_post_engagements", period: "day", values: [{ value: 12, end_time: "2026-12-15T08:00:00+0000" }, { value: 7, end_time: "2026-12-16T08:00:00+0000" }] },
            { name: "page_media_view", period: "day", values: [{ value: { a: 1 }, end_time: "2026-12-16T08:00:00+0000" }] },
            { name: "page_weekly", period: "week", values: [{ value: 99, end_time: "2026-12-16T08:00:00+0000" }] },
          ],
          paging: { next: "https://graph.test/never-followed" },
        },
      }),
    ]);
    const points = await gw.getPageInsights(creds, "pg1", ["page_post_engagements", "page_media_view"], "2026-12-14", "2026-12-17");
    expect(points).toEqual([
      { metric: "page_post_engagements", day: "2026-12-14", value: 12 },
      { metric: "page_post_engagements", day: "2026-12-15", value: 7 },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url.pathname).toBe("/v24.0/pg1/insights");
    expect(Object.fromEntries(seen[0]!.url.searchParams)).toEqual({ metric: "page_post_engagements,page_media_view", period: "day", since: "2026-12-14", until: "2026-12-17" });
  });

  it("calls the IG user insights edge", async () => {
    const { gw, seen } = scripted([() => ({ body: { data: [{ name: "reach", period: "day", values: [{ value: 40, end_time: "2026-12-16T08:00:00+0000" }] }] } })]);
    expect(await gw.getInstagramInsights(creds, "ig1", ["reach"], "2026-12-14", "2026-12-17")).toEqual([{ metric: "reach", day: "2026-12-15", value: 40 }]);
    expect(seen[0]!.url.pathname).toBe("/v24.0/ig1/insights");
  });
});

describe("verifyApp and subscribePageWebhooks", () => {
  it("verifies the app with the app token in the header only", async () => {
    const { gw, seen } = scripted([() => ({ body: { id: "42", name: "Mikxx" } })]);
    expect(await gw.verifyApp("42", "very-secret-app-secret")).toEqual({ id: "42", name: "Mikxx" });
    expect(seen[0]!.url.pathname).toBe("/v24.0/42");
    expect(seen[0]!.auth).toBe("Bearer 42|very-secret-app-secret");
    expect(seen[0]!.url.toString()).not.toContain("very-secret");
  });

  it("redacts the app secret if Meta echoes it", async () => {
    const { gw } = scripted([() => err(190, "Invalid OAuth access token: 42|very-secret-app-secret", 400)]);
    const e = await gw.verifyApp("42", "very-secret-app-secret").catch((x) => x);
    expect(e).toBeInstanceOf(GraphApiError);
    expect(e.message).not.toContain("very-secret-app-secret");
  });

  it("subscribes a page with a POST and the fields as a comma list", async () => {
    const { gw, seen } = scripted([() => ({ body: { success: true } })]);
    expect(await gw.subscribePageWebhooks(creds, "pg1", ["feed", "leadgen"])).toEqual({ success: true });
    expect(seen[0]).toMatchObject({ method: "POST", auth: `Bearer ${TOKEN}`, body: { subscribed_fields: "feed,leadgen" } });
    expect(seen[0]!.url.pathname).toBe("/v24.0/pg1/subscribed_apps");
    expect(seen[0]!.url.search).toBe("");
  });
});
