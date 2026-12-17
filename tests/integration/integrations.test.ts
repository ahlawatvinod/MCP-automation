import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setAnthropicProbe } from "../../apps/api/src/services/integrations.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, decideApproval } from "../fixtures/worker-b.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h.owner);
  h.meta.calls = [];
});
afterEach(() => setAnthropicProbe(null));

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const admin = await createUser(h, "admin@alpha.test");
  const approver = await createUser(h, "a@alpha.test");
  const marketer = await createUser(h, "m@alpha.test");
  const root = await createUser(h, "root@mikxx.test", { superadmin: true });
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
  await addMember(h, marketer.id, brand, "marketer");
  return { brand, admin, approver, marketer, root };
}

const base = (b: string) => `/v1/brands/${b}`;

describe("credentials and channels", () => {
  it("stores secrets encrypted and only ever returns fingerprints", async () => {
    const s = await setup();
    const secret = "EAAG-super-secret-token-123456";
    const r = await h.app.inject({ method: "POST", url: `${base(s.brand)}/credentials`, headers: bearer(s.admin.token), payload: { provider: "meta_app", secret, environment: "sandbox" } });
    expect(r.statusCode).toBe(201);
    expect(r.body).not.toContain(secret);
    expect(r.json().fingerprint).toBeTruthy();
    const list = await h.app.inject({ method: "GET", url: `${base(s.brand)}/credentials`, headers: bearer(s.admin.token) });
    expect(list.body).not.toContain(secret);
    expect(list.body).not.toContain("ciphertext");
    const raw = await h.owner.query("SELECT ciphertext FROM credentials WHERE brand_id = $1", [s.brand]);
    expect(Buffer.from(raw.rows[0].ciphertext).toString("utf8")).not.toContain(secret);
    const integ = await h.app.inject({ method: "GET", url: `${base(s.brand)}/integrations`, headers: bearer(s.admin.token) });
    expect(integ.json().items.find((i: { provider: string }) => i.provider === "meta_graph")).toMatchObject({ status: "configured", activation_state: "disabled", credentials: 1 });
    expect(integ.body).not.toContain(secret);
    // Marketers cannot manage credentials.
    expect((await h.app.inject({ method: "GET", url: `${base(s.brand)}/credentials`, headers: bearer(s.marketer.token) })).statusCode).toBe(403);
  });

  it("registers channels with normalised test recipients; one asset belongs to one brand", async () => {
    const s = await setup();
    const r = await h.app.inject({ method: "POST", url: `${base(s.brand)}/channels`, headers: bearer(s.admin.token), payload: { kind: "whatsapp_phone", external_id: "10987", test_recipients: ["98000 00001"] } });
    expect(r.statusCode).toBe(201);
    expect(r.json().test_recipients).toEqual(["+919800000001"]);
    const patch = await h.app.inject({ method: "PATCH", url: `${base(s.brand)}/channels/${r.json().id}`, headers: bearer(s.admin.token), payload: { test_recipients: ["+919800000002"] } });
    expect(patch.json().test_recipients).toEqual(["+919800000002"]);
    const other = await createBrandB(h, "beta");
    const otherAdmin = await createUser(h, "admin@beta.test");
    await addMember(h, otherAdmin.id, other, "brand_admin");
    const steal = await h.app.inject({ method: "POST", url: `${base(other)}/channels`, headers: bearer(otherAdmin.token), payload: { kind: "whatsapp_phone", external_id: "10987" } });
    expect(steal.statusCode).toBe(409);
    expect((await h.app.inject({ method: "DELETE", url: `${base(other)}/channels/${r.json().id}`, headers: bearer(otherAdmin.token) })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "DELETE", url: `${base(s.brand)}/channels/${r.json().id}`, headers: bearer(s.admin.token) })).statusCode).toBe(204);
    const bad = await h.app.inject({ method: "POST", url: `${base(s.brand)}/channels`, headers: bearer(s.admin.token), payload: { kind: "waba", external_id: "1", test_recipients: ["12"] } });
    expect(bad.statusCode).toBe(400);
  });
});

describe("integration tests and activation", () => {
  it("records a failed test honestly when no credential exists", async () => {
    const s = await setup();
    const r = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/meta_graph/test`, headers: bearer(s.admin.token) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: false, status: "not_configured", result: { error: "no_credential" } });
    expect(h.meta.calls).toHaveLength(0);
  });

  it("makes a real whoAmI call with the stored token and records success or failure", async () => {
    const s = await setup();
    await h.app.inject({ method: "POST", url: `${base(s.brand)}/credentials`, headers: bearer(s.admin.token), payload: { provider: "meta_app", secret: "EAAG-token-for-test", environment: "sandbox" } });
    h.meta.failNext = Object.assign(new Error("Invalid OAuth access token EAAG-token-for-test"), { status: 401 });
    const fail = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/meta_graph/test`, headers: bearer(s.admin.token) });
    expect(fail.json()).toMatchObject({ ok: false, status: "failing" });
    expect(fail.body).not.toContain("EAAG-token-for-test"); // secret redacted from the recorded error
    // A failing integration cannot be activated.
    const blocked = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/meta_graph/activate`, headers: bearer(s.admin.token), payload: { state: "sandbox" } });
    expect(blocked.statusCode).toBe(422);

    const ok = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/meta_graph/test`, headers: bearer(s.admin.token) });
    expect(ok.json()).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "graph.whoAmI", id: "fake-user" } });
    expect(h.meta.calls.at(-1)).toEqual({ method: "whoAmI", args: [{ accessToken: "EAAG-token-for-test" }] });
    const row = await h.owner.query("SELECT status, last_test_result FROM integrations WHERE brand_id = $1 AND provider = 'meta_graph'", [s.brand]);
    expect(row.rows[0].last_test_result).toMatchObject({ ok: true, environment: "sandbox" });
    expect(await auditActions(h, s.brand)).toEqual(expect.arrayContaining(["integration.test_failed", "integration.test_passed"]));
  });

  it("tests anthropic through the SDK probe without exposing the key", async () => {
    const s = await setup();
    const seen: string[] = [];
    setAnthropicProbe(async (key, model) => {
      seen.push(key);
      return { id: model };
    });
    await h.app.inject({ method: "POST", url: `${base(s.brand)}/credentials`, headers: bearer(s.admin.token), payload: { provider: "anthropic", secret: "sk-ant-test-key-0000", environment: "sandbox" } });
    const r = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/anthropic/test`, headers: bearer(s.admin.token) });
    expect(r.json()).toMatchObject({ ok: true, status: "sandbox_verified", result: { call: "anthropic.models.retrieve" } });
    expect(seen).toEqual(["sk-ant-test-key-0000"]);
    expect(r.body).not.toContain("sk-ant-test-key-0000");
  });

  it("goes live only after a passed test and a two-person approval including a superadmin", async () => {
    const s = await setup();
    const early = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/activate`, headers: bearer(s.admin.token), payload: { state: "sandbox" } });
    expect(early.statusCode).toBe(422); // not configured
    await h.app.inject({ method: "POST", url: `${base(s.brand)}/credentials`, headers: bearer(s.admin.token), payload: { provider: "whatsapp", secret: "EAAG-wa-token-0001", environment: "live" } });
    const sandbox = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/activate`, headers: bearer(s.admin.token), payload: { state: "sandbox" } });
    expect(sandbox.json()).toMatchObject({ activation_state: "sandbox" });
    const notVerified = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/activate`, headers: bearer(s.admin.token), payload: { state: "live" } });
    expect(notVerified.statusCode).toBe(422);
    expect(notVerified.json().error.code).toBe("policy.integration_not_verified");

    await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/test`, headers: bearer(s.admin.token) });
    const live = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/activate`, headers: bearer(s.admin.token), payload: { state: "live" } });
    expect(live.statusCode).toBe(202);
    const id = live.json().approval_id;
    expect((await decideApproval(h, s.brand, id, s.approver.token)).json().status).toBe("pending");
    expect((await decideApproval(h, s.brand, id, s.root.token)).json().status).toBe("executed");
    const integ = await h.owner.query("SELECT activation_state, live_approval_id FROM integrations WHERE brand_id = $1 AND provider = 'whatsapp'", [s.brand]);
    expect(integ.rows[0]).toMatchObject({ activation_state: "live", live_approval_id: id });
    // A test while live with a live credential reaches live_verified.
    const retest = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/test`, headers: bearer(s.admin.token) });
    expect(retest.json().status).toBe("live_verified");
    // Disabling is immediate.
    const off = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/whatsapp/activate`, headers: bearer(s.admin.token), payload: { state: "disabled" } });
    expect(off.json()).toMatchObject({ activation_state: "disabled" });
  });

  it("rejects unknown providers", async () => {
    const s = await setup();
    const r = await h.app.inject({ method: "POST", url: `${base(s.brand)}/integrations/n8n/test`, headers: bearer(s.admin.token) });
    expect(r.statusCode).toBe(422);
  });
});
