import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONNECTORS, centerStatus } from "../../apps/api/src/services/connectors.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * Integration Center: every status comes from recorded facts (stored credentials, real test
 * calls through the gateway, token checks), never from a request saying it worked.
 * Unimplemented connectors are always "pending".
 */
let h: Harness;
let brand: string;
let other: string;
let admin: Awaited<ReturnType<typeof createUser>>;
let sa: Awaited<ReturnType<typeof createUser>>;
const api = (method: string, url: string, token: string, payload?: unknown) =>
  h.app.inject({ method: method as "GET", url, headers: bearer(token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const center = async (b = brand, token = admin.token) => (await api("GET", `/v1/brands/${b}/integration-center`, token)).json();
const item = (c: { items: { key: string }[] }, key: string) => c.items.find((i) => i.key === key) as Record<string, any>;

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  sa = await createUser(h, "sa@ic.test", { superadmin: true });
  admin = await createUser(h, "admin@ic.test");
  brand = await createBrand(h, "ic-a");
  other = await createBrand(h, "ic-b");
  await addMember(h, admin.id, brand, "brand_admin");
  await api("POST", "/v1/admin/workflows/sync", sa.token, {});
});

describe("integration center", () => {
  it("lists implemented connectors as not configured and every future connector as pending", async () => {
    const c = await center();
    expect(c.items).toHaveLength(CONNECTORS.length);
    for (const i of c.items) {
      if (i.implemented) expect(i.status, i.key).toBe("not_configured");
      else {
        expect(i.status, i.key).toBe("pending");
        expect(i.raw, i.key).toBeNull();
        expect(i.capabilities, i.key).toEqual([]);
      }
    }
    for (const k of ["youtube", "google_ads", "google_maps", "crm_api"]) {
      expect(item(c, k)?.status, k).toBe("pending");
      expect(item(c, k)?.needs[0], k).toBeTruthy(); // the reason it is not built
    }
    // Built (0013, 0014) but no credential: not configured, never connected.
    for (const k of ["smtp", "hostinger_email", "telegram", "website_api", "custom_webhook", "gmail", "google_calendar", "google_drive", "google_sheets", "google_analytics", "linkedin", "razorpay", "stripe", "sms"]) {
      expect(item(c, k)?.status, k).toBe("not_configured");
    }
    // Dependent workflows come from the catalog.
    expect(item(c, "whatsapp").dependent_workflows.length).toBeGreaterThan(10);
    expect(item(c, "whatsapp").webhooks).toMatchObject({ callback_url: expect.stringMatching(/\/webhooks\/meta$/), verify_token_configured: true, signature_secret_configured: true });
  });

  it("moves through pending → error → disabled → connected only on real test results", async () => {
    await api("POST", `/v1/brands/${brand}/credentials`, admin.token, { provider: "meta_app", secret: "EAAG-ic-token", environment: "sandbox" });
    let c = await center();
    expect(item(c, "meta_graph").status).toBe("pending");
    expect(item(c, "meta_graph").credentials[0].fingerprint).toBeTruthy();
    expect(JSON.stringify(c)).not.toContain("EAAG-ic-token");

    h.meta.failNext = Object.assign(new Error("Invalid OAuth access token"), { status: 401 });
    await api("POST", `/v1/brands/${brand}/integrations/meta_graph/test`, admin.token);
    c = await center();
    expect(item(c, "meta_graph")).toMatchObject({ status: "error", last_test: { ok: false } });

    await api("POST", `/v1/brands/${brand}/integrations/meta_graph/test`, admin.token);
    c = await center();
    expect(item(c, "meta_graph").status).toBe("disabled"); // verified, but not switched on

    await api("POST", `/v1/brands/${brand}/integrations/meta_graph/activate`, admin.token, { state: "sandbox" });
    c = await center();
    expect(item(c, "meta_graph")).toMatchObject({ status: "connected", mode: "sandbox" });
    expect(c.counts.connected).toBe(1);
  });

  it("reports an expired token from the latest permission check and alerts before expiry", async () => {
    await api("POST", `/v1/brands/${brand}/credentials`, admin.token, { provider: "meta_app", secret: "EAAG-ic-token", environment: "sandbox" });
    const ch = await h.owner.query("INSERT INTO channel_accounts (brand_id, kind, external_id, display_name) VALUES ($1,'facebook_page','1001','Test Page') RETURNING id", [brand]);
    const soon = new Date(h.clock.now.getTime() + 2.5 * 86400000).toISOString();
    await h.owner.query("INSERT INTO channel_health (brand_id, channel_account_id, health, permissions) VALUES ($1,$2,'ok',$3)", [
      brand, ch.rows[0].id, { granted: ["pages_show_list", "pages_read_engagement"], expires_at: soon },
    ]);
    let c = await center();
    expect(item(c, "meta_graph").token).toMatchObject({ alert: true, days_left: 2 });
    expect(item(c, "meta_graph").scopes.missing).toContain("pages_manage_posts");
    await h.owner.query("INSERT INTO channel_health (brand_id, channel_account_id, health, permissions, checked_at) VALUES ($1,$2,'ok',$3, now() + interval '1 second')", [
      brand, ch.rows[0].id, { granted: [], expires_at: new Date(h.clock.now.getTime() - 60000).toISOString() },
    ]);
    c = await center();
    expect(item(c, "meta_graph").status).toBe("expired");
  });

  it("self-tests the webhook endpoint (handshake, signed delivery, forged signature)", async () => {
    const r = await api("POST", `/v1/brands/${brand}/integrations/whatsapp/webhook-test`, admin.token);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, scope: expect.stringContaining("local") });
    expect(r.json().checks.map((x: { name: string }) => x.name)).toEqual([
      "verification handshake answers the challenge",
      "wrong verify token refused",
      "signed delivery accepted",
      "forged signature refused",
    ]);
  });

  it("disconnect removes stored secrets and switches the integration off; other brands are unaffected", async () => {
    await api("POST", `/v1/brands/${brand}/credentials`, admin.token, { provider: "whatsapp", secret: "EAAG-wa-token-a", environment: "sandbox" });
    await api("POST", `/v1/brands/${other}/credentials`, sa.token, { provider: "whatsapp", secret: "EAAG-wa-b", environment: "sandbox" });
    const d = await api("POST", `/v1/brands/${brand}/integrations/whatsapp/disconnect`, admin.token);
    expect(d.json()).toMatchObject({ status: "not_configured", credentials_removed: 1 });
    expect(item(await center(), "whatsapp").status).toBe("not_configured");
    expect(item(await center(other, sa.token), "whatsapp").status).toBe("pending");
    const outsider = await createUser(h, "out@ic.test");
    await addMember(h, outsider.id, other, "brand_admin");
    expect((await api("GET", `/v1/brands/${brand}/integration-center`, outsider.token)).statusCode).toBe(403);
    expect((await api("POST", `/v1/brands/${brand}/integrations/whatsapp/disconnect`, outsider.token)).statusCode).toBe(403);
  });

  it("maps every combination honestly", () => {
    const now = new Date();
    const base = { implemented: true, credentials: 1, status: "sandbox_verified", activation_state: "sandbox", token_expires_at: null, now };
    expect(centerStatus({ ...base, implemented: false })).toBe("pending");
    expect(centerStatus({ ...base, credentials: 0, status: "not_configured" })).toBe("not_configured");
    expect(centerStatus({ ...base, status: "configured" })).toBe("pending");
    expect(centerStatus({ ...base, status: "failing" })).toBe("error");
    expect(centerStatus(base)).toBe("connected");
    expect(centerStatus({ ...base, status: "live_verified", activation_state: "live" })).toBe("verified");
    expect(centerStatus({ ...base, activation_state: "disabled" })).toBe("disabled");
    expect(centerStatus({ ...base, token_expires_at: new Date(now.getTime() - 1).toISOString() })).toBe("expired");
  });

  it("lists the MCP server's real tool registry for the dashboard", async () => {
    const r = await api("GET", "/v1/mcp/tools", admin.token);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.count).toBe(52);
    expect(body.items).toHaveLength(52);
    expect(body.endpoint).toMatch(/\/mcp$/);
    const create = body.items.find((t: { name: string }) => t.name === "mikxx_custom_workflow_create");
    expect(create).toMatchObject({ scope: "workflows.manage", kind: "write" });
    const enable = body.items.find((t: { name: string }) => t.name === "mikxx_custom_workflow_request_enable");
    expect(enable.approval_actions).toContain("custom_workflow.enable");
    for (const t of body.items) expect(Object.keys(t).sort()).toEqual(["approval_actions", "area", "description", "input", "kind", "name", "scope", "title"]);
    expect((await h.app.inject({ method: "GET", url: "/v1/mcp/tools" })).statusCode).toBe(401);
  });
});
