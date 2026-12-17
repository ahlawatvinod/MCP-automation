import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => resetDb(h.owner));

describe("auth and tenancy", () => {
  it("logs in, rejects bad passwords, and protects routes", async () => {
    const u = await createUser(h, "admin@mikxx.test", { superadmin: true });
    const good = await h.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "admin@mikxx.test", password: u.password } });
    expect(good.statusCode).toBe(200);
    expect(good.json().token).toBeTruthy();
    const bad = await h.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "admin@mikxx.test", password: "nope-nope-nope" } });
    expect(bad.statusCode).toBe(401);
    expect((await h.app.inject({ method: "GET", url: "/v1/brands" })).statusCode).toBe(401);
    const me = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(u.token) });
    expect(me.json()).toMatchObject({ kind: "user", is_superadmin: true });
  });

  it("isolates brands: a member of A cannot read B", async () => {
    const a = await createBrand(h, "alpha");
    const b = await createBrand(h, "beta");
    const u = await createUser(h, "marketer@alpha.test");
    await addMember(h, u.id, a, "marketer");
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${a}`, headers: bearer(u.token) })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${b}`, headers: bearer(u.token) })).statusCode).toBe(403);
    const list = await h.app.inject({ method: "GET", url: "/v1/brands", headers: bearer(u.token) });
    expect(list.json().items.map((x: { id: string }) => x.id)).toEqual([a]);
  });

  it("superadmin creates brands with every integration disabled and zero ad budget", async () => {
    const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
    const r = await h.app.inject({ method: "POST", url: "/v1/brands", headers: bearer(sa.token), payload: { slug: "gamma", name: "Gamma" } });
    expect(r.statusCode).toBe(201);
    const id = r.json().id;
    const integ = await h.owner.query("SELECT provider, activation_state FROM integrations WHERE brand_id = $1", [id]);
    expect(integ.rows).toHaveLength(4);
    expect(integ.rows.every((x) => x.activation_state === "disabled")).toBe(true);
    const budget = await h.owner.query("SELECT daily_cap_minor FROM ad_budgets WHERE brand_id = $1", [id]);
    expect(Number(budget.rows[0].daily_cap_minor)).toBe(0);
  });
});

describe("approval queue", () => {
  it("routes a role change through approval with no self-approval, then executes once", async () => {
    const brand = await createBrand(h, "alpha");
    const admin = await createUser(h, "admin@alpha.test");
    const approver = await createUser(h, "approver@alpha.test");
    const newbie = await createUser(h, "newbie@alpha.test");
    await addMember(h, admin.id, brand, "brand_admin");
    await addMember(h, approver.id, brand, "approver");

    const req = await h.app.inject({
      method: "PUT",
      url: `/v1/brands/${brand}/members`,
      headers: bearer(admin.token),
      payload: { user_id: newbie.id, role: "marketer" },
    });
    expect(req.statusCode).toBe(202);
    const approvalId = req.json().approval_id;

    // Duplicate pending request for the same target is refused.
    const dup = await h.app.inject({ method: "PUT", url: `/v1/brands/${brand}/members`, headers: bearer(admin.token), payload: { user_id: newbie.id, role: "viewer" } });
    expect(dup.statusCode).toBe(409);

    const self = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${approvalId}/decision`, headers: bearer(admin.token), payload: { decision: "approve" } });
    expect(self.statusCode).toBe(403);

    const ok = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${approvalId}/decision`, headers: bearer(approver.token), payload: { decision: "approve", comment: "ok" } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json(), ok.body).toMatchObject({ status: "executed", executed: true });

    const role = await h.owner.query("SELECT role FROM brand_memberships WHERE user_id = $1", [newbie.id]);
    expect(role.rows[0].role).toBe("marketer");

    const again = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${approvalId}/decision`, headers: bearer(approver.token), payload: { decision: "approve" } });
    expect(again.statusCode).toBe(403);

    const audit = await h.owner.query("SELECT action FROM audit_log WHERE target_id = $1 ORDER BY id", [approvalId]);
    expect(audit.rows.map((r) => r.action)).toEqual(["approval.requested", "approval.approve", "approval.executed"]);
  });

  it("refuses to execute a request whose payload was altered after creation", async () => {
    const brand = await createBrand(h, "alpha");
    const admin = await createUser(h, "admin@alpha.test");
    const approver = await createUser(h, "approver@alpha.test");
    const target = await createUser(h, "target@alpha.test");
    await addMember(h, admin.id, brand, "brand_admin");
    await addMember(h, approver.id, brand, "approver");
    const req = await h.app.inject({ method: "PUT", url: `/v1/brands/${brand}/members`, headers: bearer(admin.token), payload: { user_id: target.id, role: "viewer" } });
    const id = req.json().approval_id;
    await h.owner.query(`UPDATE approval_requests SET payload = jsonb_set(payload, '{role}', '"brand_admin"') WHERE id = $1`, [id]);
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${id}/decision`, headers: bearer(approver.token), payload: { decision: "approve" } });
    expect(r.json()).toMatchObject({ status: "failed", executed: false });
    const role = await h.owner.query("SELECT 1 FROM brand_memberships WHERE user_id = $1", [target.id]);
    expect(role.rowCount).toBe(0);
  });

  it("machine keys can request but never decide; API key secret is shown once and not stored", async () => {
    const brand = await createBrand(h, "alpha");
    const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
    const issued = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${brand}/api-keys`,
      headers: bearer(sa.token),
      payload: { name: "claude-mcp", client_kind: "mcp", scopes: ["approvals.read", "approvals.request", "brand.read"] },
    });
    expect(issued.statusCode).toBe(201);
    const key = issued.json().key as string;
    const stored = await h.owner.query("SELECT key_hash FROM api_keys");
    expect(JSON.stringify(stored.rows)).not.toContain(key);

    const me = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key) });
    expect(me.json()).toMatchObject({ kind: "api_key", client_kind: "mcp", brand_id: brand });

    const list = await h.app.inject({ method: "GET", url: `/v1/brands/${brand}/approvals`, headers: bearer(key) });
    expect(list.statusCode).toBe(200);
    const fake = "00000000-0000-0000-0000-000000000000";
    const decide = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${fake}/decision`, headers: bearer(key), payload: { decision: "approve" } });
    expect(decide.statusCode).toBe(403);
  });

  it("platform live mode needs two superadmins", async () => {
    const s1 = await createUser(h, "s1@mikxx.test", { superadmin: true });
    const s2 = await createUser(h, "s2@mikxx.test", { superadmin: true });
    const s3 = await createUser(h, "s3@mikxx.test", { superadmin: true });
    const r = await h.app.inject({ method: "POST", url: "/v1/admin/live-mode", headers: bearer(s1.token), payload: { enabled: true, justification: "Launch after sandbox tests" } });
    expect(r.statusCode).toBe(202);
    const id = r.json().approval_id;
    const first = await h.app.inject({ method: "POST", url: `/v1/admin/approvals/${id}/decision`, headers: bearer(s2.token), payload: { decision: "approve" } });
    expect(first.json().status).toBe("pending");
    let live = await h.owner.query("SELECT value FROM platform_settings WHERE key = 'live_mode'");
    expect(live.rows[0].value).toBe(false);
    const second = await h.app.inject({ method: "POST", url: `/v1/admin/approvals/${id}/decision`, headers: bearer(s3.token), payload: { decision: "approve" } });
    expect(second.json().status).toBe("executed");
    live = await h.owner.query("SELECT value FROM platform_settings WHERE key = 'live_mode'");
    expect(live.rows[0].value).toBe(true);
  });
});
