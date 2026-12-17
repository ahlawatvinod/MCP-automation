import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateApiKey, signMetaPayload } from "@mikxx/core";
import { setAnthropicProbe } from "../../apps/api/src/services/integrations.ts";
import { setDomainProbes } from "../../apps/api/src/services/setup-items/domain-server.ts";
import { invalidateWebhookSecrets } from "../../apps/api/src/services/setup-items/meta-secrets.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ PUBLIC_BASE_URL: "https://automation.mikxx.com", MCP_PUBLIC_URL: "https://mcp.mikxx.com/mcp", CORS_ORIGINS: "https://admin.mikxx.com" });
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  invalidateWebhookSecrets(h.deps);
  h.meta.calls = [];
  h.meta.failNext = null;
});
afterEach(() => {
  setAnthropicProbe(null);
  setDomainProbes(null);
  delete (h.meta as Partial<typeof h.meta>).getAssetInfo; // back to the prototype fake
  h.meta.tokenInfo = { ...h.meta.tokenInfo, expiresAt: null };
});

async function setup() {
  const brand = await createBrand(h, "mikxx");
  const root = await createUser(h, "root@mikxx.test", { superadmin: true });
  const admin = await createUser(h, "admin@mikxx.test");
  const approver = await createUser(h, "approver@mikxx.test");
  const marketer = await createUser(h, "marketer@mikxx.test");
  const viewer = await createUser(h, "viewer@mikxx.test");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
  await addMember(h, marketer.id, brand, "marketer");
  await addMember(h, viewer.id, brand, "viewer");
  return { brand, root, admin, approver, marketer, viewer };
}

async function machineKey(brandId: string, scopes: string[]) {
  const k = generateApiKey("mcp");
  await h.owner.query("INSERT INTO api_keys (brand_id, name, prefix, key_hash, scopes, client_kind) VALUES ($1,'mcp',$2,$3,$4,'mcp')", [brandId, k.prefix, k.hash, scopes]);
  return k.key;
}

const bodies: string[] = [];
async function call(method: "GET" | "POST", url: string, token: string, payload?: unknown) {
  const r = await h.app.inject({ method, url, headers: bearer(token), ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(r.body);
  return r;
}
const admin = (token: string, item: string, action: string, input: Record<string, unknown> = {}, entryId?: string) =>
  call("POST", `/v1/admin/setup/${item}/${action}`, token, { input, ...(entryId ? { entryId } : {}) });
const brandAct = (brandId: string, token: string, item: string, action: string, input: Record<string, unknown> = {}, entryId?: string) =>
  call("POST", `/v1/brands/${brandId}/setup/${item}/${action}`, token, { input, ...(entryId ? { entryId } : {}) });
const item = (body: { items: { id: string }[] }, id: string) => body.items.find((i) => i.id === id) as unknown as { status: Record<string, any>; actions: { id: string; needs_approval?: boolean }[] };

describe("setup wizard access", () => {
  it("platform items are superadmin-only; machine keys are refused", async () => {
    const s = await setup();
    const r = await call("GET", "/v1/admin/setup", s.root.token);
    expect(r.statusCode).toBe(200);
    const ids = r.json().items.map((i: { id: string }) => i.id);
    for (const id of ["meta-business", "meta-app", "meta-system-user", "webhooks", "anthropic", "domain-server", "second-superadmin", "live-safety"]) expect(ids).toContain(id);
    expect(r.json().progress.total).toBeGreaterThan(0);
    expect(item(r.json(), "live-safety").actions).toEqual([]);
    expect((await call("GET", "/v1/admin/setup", s.admin.token)).statusCode).toBe(403);
    expect((await admin(s.admin.token, "meta-app", "test")).statusCode).toBe(403);
    const key = await machineKey(s.brand, ["*"]);
    expect((await call("GET", "/v1/admin/setup", key)).statusCode).toBe(403);
    expect((await call("GET", `/v1/brands/${s.brand}/setup`, key)).statusCode).toBe(403);
    expect((await brandAct(s.brand, key, "ad-limits", "configure", { daily_cap_minor: 1, monthly_cap_minor: 2 })).statusCode).toBe(403);
    // Unknown items and actions an item does not offer.
    expect((await admin(s.root.token, "nope", "test")).statusCode).toBe(404);
    expect((await admin(s.root.token, "live-safety", "configure")).statusCode).toBe(400);
  });

  it("brand items need the item's permission", async () => {
    const s = await setup();
    const full = await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token);
    expect(full.statusCode).toBe(200);
    expect(full.json().items.map((i: { id: string }) => i.id)).toEqual(
      expect.arrayContaining(["whatsapp-account", "whatsapp-phone", "facebook-pages", "instagram-accounts", "ad-accounts", "lead-forms", "consent-policy", "ad-limits"]),
    );
    // Viewer: nothing manageable. Marketer: only ad limits (ads.write), no channel management.
    expect((await call("GET", `/v1/brands/${s.brand}/setup`, s.viewer.token)).statusCode).toBe(403);
    const m = await call("GET", `/v1/brands/${s.brand}/setup`, s.marketer.token);
    expect(m.json().items.map((i: { id: string }) => i.id)).toEqual(["ad-limits"]);
    expect((await brandAct(s.brand, s.marketer.token, "facebook-pages", "connect", { external_id: "111222333" })).statusCode).toBe(403);
    expect((await brandAct(s.brand, s.marketer.token, "consent-policy", "configure", {})).statusCode).toBe(403);
    // Another brand's admin cannot reach this brand.
    const other = await createBrand(h, "other");
    const otherAdmin = await createUser(h, "admin@other.test");
    await addMember(h, otherAdmin.id, other, "brand_admin");
    expect((await call("GET", `/v1/brands/${s.brand}/setup`, otherAdmin.token)).statusCode).toBe(403);
  });
});

describe("platform items", () => {
  it("never returns a stored secret (only the one-time verify token reveal)", async () => {
    const s = await setup();
    bodies.length = 0;
    const secrets = {
      app: "app-secret-0123456789abcdef",
      sys: "EAAsystemusertoken0123456789abcdef",
      anth: "sk-ant-api03-supersecretkey-0123456789",
      page: "EAApagetoken-0123456789abcdefghij",
    };
    expect((await admin(s.root.token, "meta-app", "configure", { app_id: "1234567890", app_secret: secrets.app })).statusCode).toBe(200);
    expect((await admin(s.root.token, "meta-system-user", "connect", { token: secrets.sys })).statusCode).toBe(200);
    expect((await admin(s.root.token, "anthropic", "connect", { api_key: secrets.anth })).statusCode).toBe(200);
    expect((await admin(s.root.token, "meta-business", "configure", { business_id: "998877665544" })).statusCode).toBe(200);
    setAnthropicProbe(async (_k, model) => ({ id: model }));
    for (const [it, a] of [["meta-app", "test"], ["meta-system-user", "test"], ["meta-system-user", "permissions"], ["anthropic", "test"], ["meta-business", "refresh"]]) {
      expect((await admin(s.root.token, it!, a!)).statusCode).toBe(200);
    }
    // Failure messages are redacted too.
    h.meta.failNext = new Error(`Invalid OAuth access token ${secrets.sys}`);
    const failed = await admin(s.root.token, "meta-system-user", "test");
    expect(failed.json()).toMatchObject({ ok: false, state: "error" });
    expect(failed.body).toContain("[redacted]");
    const wh = await admin(s.root.token, "webhooks", "configure");
    const verifyToken = wh.json().detail.verify_token as string;
    expect(verifyToken.length).toBeGreaterThan(20);
    bodies.pop(); // the single allowed reveal

    const page = await brandAct(s.brand, s.admin.token, "facebook-pages", "connect", { external_id: "5550001", display_name: "Mikxx", token: secrets.page });
    expect(page.statusCode).toBe(200);
    await brandAct(s.brand, s.admin.token, "facebook-pages", "refresh");
    await call("GET", "/v1/admin/setup", s.root.token);
    await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token);
    await call("GET", `/v1/brands/${s.brand}/setup`, s.root.token);

    const all = bodies.join("\n");
    for (const v of [...Object.values(secrets), verifyToken]) expect(all).not.toContain(v);
    const st = await call("GET", "/v1/admin/setup", s.root.token);
    expect(item(st.json(), "meta-app").status.masked.secret).toMatch(/^…cdef \(/);
    expect(item(st.json(), "webhooks").status.masked.callback_url).toBe("https://automation.mikxx.com/webhooks/meta");
  });

  it("meta app: env fallback, vault secret, verifyApp test, and webhook signatures follow the vault", async () => {
    const s = await setup();
    let st = await call("GET", "/v1/admin/setup", s.root.token);
    expect(item(st.json(), "meta-app").status.masked.secret_source).toBe("env");
    const secret = "vault-app-secret-0123456789";
    await admin(s.root.token, "meta-app", "configure", { app_id: "1234567890", app_secret: secret });
    const t = await admin(s.root.token, "meta-app", "test");
    expect(t.json()).toMatchObject({ ok: true, state: "verified" });
    expect(h.meta.calls.find((c) => c.method === "verifyApp")?.args).toEqual(["1234567890", secret]);
    st = await call("GET", "/v1/admin/setup", s.root.token);
    expect(item(st.json(), "meta-app").status).toMatchObject({ state: "verified", masked: { secret_source: "vault", app_id: "…7890" } });

    const body = JSON.stringify({ object: "page", entry: [] });
    const withVault = await h.app.inject({ method: "POST", url: "/webhooks/meta", headers: { "content-type": "application/json", "x-hub-signature-256": signMetaPayload(body, secret) }, payload: body });
    expect(withVault.statusCode).toBe(200);
    const withEnv = await h.app.inject({ method: "POST", url: "/webhooks/meta", headers: { "content-type": "application/json", "x-hub-signature-256": signMetaPayload(body, "test-app-secret") }, payload: body });
    expect(withEnv.statusCode).toBe(401);

    h.meta.failNext = Object.assign(new Error("Error validating client secret"), { kind: "auth", graphCode: 101 });
    const bad = await admin(s.root.token, "meta-app", "test");
    expect(bad.json()).toMatchObject({ ok: false, state: "error" });
    st = await call("GET", "/v1/admin/setup", s.root.token);
    expect(item(st.json(), "meta-app").status.error).toMatchObject({ code: "meta.auth.101" });

    // Disconnect: vault gone, env fallback back in effect for webhooks.
    await admin(s.root.token, "meta-app", "disconnect");
    const again = await h.app.inject({ method: "POST", url: "/webhooks/meta", headers: { "content-type": "application/json", "x-hub-signature-256": signMetaPayload(body, "test-app-secret") }, payload: body });
    expect(again.statusCode).toBe(200);
  });

  it("system user: lists missing permissions and expiry", async () => {
    const s = await setup();
    await admin(s.root.token, "meta-system-user", "connect", { token: "EAAsystemusertoken0123456789abcdef" });
    h.meta.tokenInfo = { ...h.meta.tokenInfo, expiresAt: "2027-03-01T00:00:00.000Z" };
    const r = await admin(s.root.token, "meta-system-user", "permissions");
    expect(r.statusCode).toBe(200);
    const missing = r.json().detail.permissions.missing as string[];
    expect(missing).toEqual(expect.arrayContaining(["pages_manage_posts", "instagram_content_publish", "instagram_manage_comments", "ads_management", "pages_show_list"]));
    expect(missing).not.toContain("whatsapp_business_messaging");
    const st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "meta-system-user").status;
    expect(st.permissions.missing).toEqual(missing);
    expect(st.masked.expires).toBe("2027-03-01T00:00:00.000Z");
    expect(st.state).toBe("connected"); // not verified while permissions are missing
  });

  it("webhooks: generates a verify token once and passes the self-handshake", async () => {
    const s = await setup();
    const c = await admin(s.root.token, "webhooks", "configure");
    expect(c.json().detail).toMatchObject({ shown_once: true, callback_url: "https://automation.mikxx.com/webhooks/meta" });
    const token = c.json().detail.verify_token as string;
    const t = await admin(s.root.token, "webhooks", "test");
    expect(t.json()).toMatchObject({ ok: true, state: "verified" });
    // The vault token replaced the env one for the live route.
    const old = await h.app.inject({ method: "GET", url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=abc" });
    expect(old.statusCode).toBe(403);
    const ok = await h.app.inject({ method: "GET", url: `/webhooks/meta?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=abc` });
    expect(ok.body).toBe("abc");
    const st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "webhooks").status;
    expect(st.state).toBe("verified");
    expect(JSON.stringify(st)).not.toContain(token);
  });

  it("anthropic: stores the key, tests through the probe, disconnects", async () => {
    const s = await setup();
    await admin(s.root.token, "anthropic", "connect", { api_key: "sk-ant-api03-0123456789abcdefghij" });
    let seen = "";
    setAnthropicProbe(async (k, model) => ((seen = k), { id: model }));
    expect((await admin(s.root.token, "anthropic", "test")).json()).toMatchObject({ ok: true, state: "verified" });
    expect(seen).toBe("sk-ant-api03-0123456789abcdefghij");
    setAnthropicProbe(async () => {
      throw Object.assign(new Error("invalid x-api-key"), { status: 401 });
    });
    const bad = await admin(s.root.token, "anthropic", "test");
    expect(bad.json()).toMatchObject({ ok: false, state: "error", detail: { error: { code: "http_401" } } });
    expect((await admin(s.root.token, "anthropic", "disconnect")).json()).toMatchObject({ ok: true, state: "not_started" });
  });

  it("domain and server: injected probes, honest when unreachable", async () => {
    const s = await setup();
    setDomainProbes({ resolve4: async () => ["203.0.113.10"], fetch: async () => ({ status: 200 }), tlsExpiry: async () => new Date(Date.now() + 40 * 86400_000) });
    const ok = await admin(s.root.token, "domain-server", "test");
    expect(ok.json()).toMatchObject({ ok: true, state: "verified" });
    let st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "domain-server").status;
    expect(st.entries.map((e: { label: string }) => e.label)).toEqual(["https://automation.mikxx.com", "https://mcp.mikxx.com"]);
    expect(st.entries[0].masked).toMatchObject({ ipv4: "203.0.113.10", healthz: "200" });
    expect(Number(st.entries[0].masked.tls_days_left)).toBeGreaterThanOrEqual(39);
    setDomainProbes({ resolve4: async () => ["203.0.113.10"], fetch: async () => { throw new Error("connect ECONNREFUSED"); } });
    const down = await admin(s.root.token, "domain-server", "refresh");
    expect(down.json()).toMatchObject({ ok: false, state: "error" });
    st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "domain-server").status;
    expect(st.summary).toMatch(/not deployed yet/i);
  });

  it("live safety is a read-only summary", async () => {
    const s = await setup();
    const st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "live-safety").status;
    expect(st.masked).toMatchObject({ live_mode: "false", outbound_paused: "false", brands_live: "0" });
  });
});

describe("second superadmin", () => {
  it("invite → accept → two superadmins; promoting an existing account needs another superadmin", async () => {
    const s = await setup();
    // Promoting an existing account while only one superadmin exists is refused.
    expect((await admin(s.root.token, "second-superadmin", "connect", { email: "admin@mikxx.test", name: "Admin" })).statusCode).toBe(422);
    const inv = await admin(s.root.token, "second-superadmin", "connect", { email: "second@mikxx.test", name: "Second" });
    expect(inv.statusCode).toBe(200);
    const url = inv.json().detail.invite_url as string;
    expect(url.startsWith("https://admin.mikxx.com/invite#token=")).toBe(true);
    const token = url.split("#token=")[1]!;
    const stored = await h.owner.query("SELECT token_hash FROM user_invites");
    expect(stored.rows[0].token_hash).not.toContain(token);
    // Disabled until accepted: cannot sign in, not counted.
    let st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "second-superadmin").status;
    expect(st).toMatchObject({ state: "in_progress", masked: { active_superadmins: "1", open_invites: "1" } });
    expect(JSON.stringify(st)).not.toContain(token);

    expect((await h.app.inject({ method: "POST", url: "/v1/auth/invite/accept", payload: { token, password: "short" } })).statusCode).toBe(400);
    const acc = await h.app.inject({ method: "POST", url: "/v1/auth/invite/accept", payload: { token, password: "a long enough passphrase" } });
    expect(acc.statusCode).toBe(200);
    expect(acc.json()).toMatchObject({ email: "second@mikxx.test", is_superadmin: true });
    expect((await h.app.inject({ method: "POST", url: "/v1/auth/invite/accept", payload: { token, password: "a long enough passphrase" } })).statusCode).toBe(400);
    const login = await h.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "second@mikxx.test", password: "a long enough passphrase" } });
    expect(login.statusCode).toBe(200);
    st = item((await call("GET", "/v1/admin/setup", s.root.token)).json(), "second-superadmin").status;
    expect(st).toMatchObject({ state: "connected", masked: { active_superadmins: "2" } });

    // With two superadmins, promoting an account is an approval the other superadmin decides.
    const req = await admin(s.root.token, "second-superadmin", "connect", { email: "admin@mikxx.test", name: "Admin" });
    expect(req.statusCode).toBe(202);
    expect(req.json()).toMatchObject({ state: "pending_approval", approval_required: true });
    const id = req.json().approval_id;
    const self = await h.app.inject({ method: "POST", url: `/v1/admin/approvals/${id}/decision`, headers: bearer(s.root.token), payload: { decision: "approve" } });
    expect(self.statusCode).toBe(403);
    const second = login.json().token as string;
    const dec = await h.app.inject({ method: "POST", url: `/v1/admin/approvals/${id}/decision`, headers: bearer(second), payload: { decision: "approve" } });
    expect(dec.json()).toMatchObject({ status: "executed", executed: true });
    const u = await h.owner.query("SELECT is_superadmin FROM users WHERE email = 'admin@mikxx.test'");
    expect(u.rows[0].is_superadmin).toBe(true);
    const audits = (await h.owner.query("SELECT action FROM audit_log")).rows.map((r) => r.action);
    expect(audits).toEqual(expect.arrayContaining(["user.invited", "superadmin.invite_bootstrap", "user.invite_accepted", "user.superadmin_granted"]));
  });

  it("the plain create-user endpoint cannot make a superadmin (Setup only)", async () => {
    const s = await setup();
    const r = await h.app.inject({ method: "POST", url: "/v1/admin/users", headers: bearer(s.root.token), payload: { email: "sneaky@mikxx.test", name: "Sneaky", password: "a long enough passphrase", is_superadmin: true } });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("policy.superadmin_via_setup");
    expect((await h.owner.query("SELECT 1 FROM users WHERE email = 'sneaky@mikxx.test'")).rowCount).toBe(0);
    const plain = await h.app.inject({ method: "POST", url: "/v1/admin/users", headers: bearer(s.root.token), payload: { email: "plain@mikxx.test", name: "Plain", password: "a long enough passphrase" } });
    expect(plain.statusCode).toBe(201);
    expect(plain.json().is_superadmin).toBe(false);
  });
});

describe("brand items", () => {
  it("first account connects directly; an additional one needs another person's approval", async () => {
    const s = await setup();
    const first = await brandAct(s.brand, s.admin.token, "facebook-pages", "connect", { external_id: "5550001", display_name: "Mikxx", token: "EAApagetoken-0123456789abcdefghij" });
    expect(first.json()).toMatchObject({ ok: true, state: "connected" });
    let st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token)).json(), "facebook-pages");
    expect(st.actions.find((a) => a.id === "connect")?.needs_approval).toBe(true);
    const second = await brandAct(s.brand, s.admin.token, "facebook-pages", "connect", { external_id: "5550002", display_name: "Mikxx Two" });
    expect(second.statusCode).toBe(202);
    expect(second.json()).toMatchObject({ state: "pending_approval", approval_required: true });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM channel_accounts WHERE kind = 'facebook_page'")).rows[0].n).toBe(1);
    const id = second.json().approval_id;
    expect((await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/approvals/${id}/decision`, headers: bearer(s.admin.token), payload: { decision: "approve" } })).statusCode).toBe(403);
    const dec = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/approvals/${id}/decision`, headers: bearer(s.approver.token), payload: { decision: "approve" } });
    expect(dec.json()).toMatchObject({ status: "executed", executed: true });
    st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token)).json(), "facebook-pages");
    expect(st.status.entries.map((e: { masked: { id: string } }) => e.masked.id).sort()).toEqual(["…0001", "…0002"]);

    // The plain channels route follows the same rule.
    const wa1 = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/channels`, headers: bearer(s.admin.token), payload: { kind: "whatsapp_phone", external_id: "10987" } });
    expect(wa1.statusCode).toBe(201);
    const wa2 = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/channels`, headers: bearer(s.admin.token), payload: { kind: "whatsapp_phone", external_id: "10988" } });
    expect(wa2.statusCode).toBe(202);
    expect(wa2.json()).toMatchObject({ approval_required: true });
  });

  it("test, refresh, permissions and disconnect on an asset record last sync and errors", async () => {
    const s = await setup();
    await brandAct(s.brand, s.admin.token, "whatsapp-phone", "connect", { external_id: "10987", token: "EAAwhatsapptoken-0123456789abcdef", test_recipients: "+919800000001\n98000 00002" });
    const ch = (await h.owner.query("SELECT id, test_recipients FROM channel_accounts WHERE kind = 'whatsapp_phone'")).rows[0];
    expect(ch.test_recipients).toEqual(["+919800000001", "+919800000002"]);
    h.meta.getAssetInfo = async (...a) => {
      h.meta.calls.push({ method: "getAssetInfo", args: a });
      return { id: a[2], name: "Mikxx", health: "ok", fields: { quality_rating: "GREEN", messaging_limit_tier: "TIER_1K", name_status: "APPROVED", display_phone_number: "+91 98000 00000" } };
    };
    const r = await brandAct(s.brand, s.admin.token, "whatsapp-phone", "refresh");
    expect(r.json()).toMatchObject({ ok: true, state: "verified" });
    expect(h.meta.calls.find((c) => c.method === "getAssetInfo")?.args.slice(1)).toEqual(["whatsapp_phone", "10987"]);
    let st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token)).json(), "whatsapp-phone").status;
    expect(st.state).toBe("verified");
    expect(st.entries[0].masked).toMatchObject({ id: "…0987", quality_rating: "GREEN", messaging_limit_tier: "TIER_1K", name_status: "APPROVED", test_recipients: "2" });
    expect(st.last_sync_at).toBeTruthy();

    const p = await brandAct(s.brand, s.admin.token, "whatsapp-phone", "permissions", {}, ch.id);
    expect(p.json()).toMatchObject({ ok: true, state: "verified" });

    h.meta.getAssetInfo = async () => {
      throw Object.assign(new Error("Unsupported get request"), { kind: "permission", graphCode: 100 });
    };
    const bad = await brandAct(s.brand, s.admin.token, "whatsapp-phone", "test", {}, ch.id);
    expect(bad.json()).toMatchObject({ ok: false, state: "error" });
    st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token)).json(), "whatsapp-phone").status;
    expect(st.state).toBe("error");
    expect(st.entries[0].error).toMatchObject({ code: "meta.permission.100" });

    const d = await brandAct(s.brand, s.admin.token, "whatsapp-phone", "disconnect", {}, ch.id);
    expect(d.json()).toMatchObject({ ok: true });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM channel_accounts")).rows[0].n).toBe(0);
  });

  it("consent policy: first save applies, later changes go through approval", async () => {
    const s = await setup();
    const policy = {
      website_text: "I agree to receive offers from Mikxx on WhatsApp.",
      lead_form_text: "Yes, send me offers on WhatsApp.",
      consent_field_key: "marketing_opt_in",
      double_opt_in: false,
      opt_out_keywords: "ruko, nahi chahiye",
      marketing_per_contact_per_week: 1,
    };
    expect((await brandAct(s.brand, s.admin.token, "consent-policy", "configure", { ...policy, marketing_per_contact_per_week: 9 })).statusCode).toBe(422);
    const first = await brandAct(s.brand, s.admin.token, "consent-policy", "configure", policy);
    expect(first.json()).toMatchObject({ ok: true, state: "connected" });
    let b = (await h.owner.query("SELECT settings FROM brands WHERE id = $1", [s.brand])).rows[0].settings;
    expect(b.consent.current).toMatchObject({ version: 1, opt_out_keywords: ["ruko", "nahi chahiye"], marketing_per_contact_per_week: 1 });
    expect(b.marketing_per_contact_per_week).toBe(1);

    const second = await brandAct(s.brand, s.admin.token, "consent-policy", "configure", { ...policy, double_opt_in: true });
    expect(second.statusCode).toBe(202);
    b = (await h.owner.query("SELECT settings FROM brands WHERE id = $1", [s.brand])).rows[0].settings;
    expect(b.consent.current.version).toBe(1);
    const dec = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/approvals/${second.json().approval_id}/decision`, headers: bearer(s.approver.token), payload: { decision: "approve" } });
    expect(dec.json()).toMatchObject({ status: "executed" });
    b = (await h.owner.query("SELECT settings FROM brands WHERE id = $1", [s.brand])).rows[0].settings;
    expect(b.consent.current).toMatchObject({ version: 2, double_opt_in: true });
    expect(b.consent.history).toHaveLength(1);
    const st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.admin.token)).json(), "consent-policy").status;
    expect(st.masked).toMatchObject({ version: "2", previous_versions: "1" });
  });

  it("ad limits: configure files the existing budget.set_caps approval", async () => {
    const s = await setup();
    const r = await brandAct(s.brand, s.marketer.token, "ad-limits", "configure", { daily_cap_minor: 50000, monthly_cap_minor: 1000000, justification: "Pilot" });
    expect(r.statusCode).toBe(202);
    const a = (await h.owner.query("SELECT action, payload FROM approval_requests WHERE id = $1", [r.json().approval_id])).rows[0];
    expect(a).toMatchObject({ action: "budget.set_caps", payload: { daily_cap_minor: 50000, monthly_cap_minor: 1000000 } });
    const st = item((await call("GET", `/v1/brands/${s.brand}/setup`, s.marketer.token)).json(), "ad-limits").status;
    expect(st.state).toBe("pending_approval");
    expect((await brandAct(s.brand, s.marketer.token, "ad-limits", "configure", { daily_cap_minor: 5, monthly_cap_minor: 1 })).statusCode).toBe(422);
  });

  it("audits every action", async () => {
    const s = await setup();
    await brandAct(s.brand, s.admin.token, "facebook-pages", "connect", { external_id: "5550001" });
    await brandAct(s.brand, s.admin.token, "facebook-pages", "connect", { external_id: "bad id!" });
    await admin(s.root.token, "webhooks", "refresh");
    const rows = (await h.owner.query("SELECT brand_id, actor_id, target_id, metadata FROM audit_log WHERE action = 'setup.action' ORDER BY id")).rows;
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ brand_id: s.brand, actor_id: s.admin.id, target_id: "facebook-pages", metadata: { action: "connect", ok: true } });
    expect(rows[1].metadata).toMatchObject({ ok: false, error: "bad_request" });
    expect(rows[2]).toMatchObject({ brand_id: null, actor_id: s.root.id, target_id: "webhooks" });
  });
});
