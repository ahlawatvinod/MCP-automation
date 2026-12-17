import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { auditActions, createBrandB, decideApproval, fixtureCatalog } from "../fixtures/worker-b.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/catalog.json", import.meta.url));
const IDS = ["MX-990", "MX-991", "SW-990"];

let h: Harness;
let prevCatalog: string | undefined;
beforeAll(async () => {
  h = await startHarness();
  prevCatalog = process.env.MIKXX_WORKFLOW_CATALOG;
  process.env.MIKXX_WORKFLOW_CATALOG = FIXTURE;
});
afterAll(async () => {
  if (prevCatalog === undefined) delete process.env.MIKXX_WORKFLOW_CATALOG;
  else process.env.MIKXX_WORKFLOW_CATALOG = prevCatalog;
  await h.owner.query("DELETE FROM workflows WHERE id = ANY($1)", [IDS]);
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  // resetDb keeps the global catalog; remove only this file's fixture rows.
  await h.owner.query("DELETE FROM workflows WHERE id = ANY($1)", [IDS]);
});

async function setup() {
  const brand = await createBrandB(h, "alpha");
  const admin = await createUser(h, "admin@alpha.test");
  const approver = await createUser(h, "a@alpha.test");
  const viewer = await createUser(h, "v@alpha.test");
  const root = await createUser(h, "root@mikxx.test", { superadmin: true });
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
  await addMember(h, viewer.id, brand, "viewer");
  const sync = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(root.token), payload: {} });
  expect(sync.statusCode).toBe(200);
  return { brand, admin, approver, viewer, root, sync: sync.json() };
}

async function enable(s: Awaited<ReturnType<typeof setup>>, id: string) {
  const r = await h.app.inject({ method: "PUT", url: `/v1/brands/${s.brand}/workflows/${id}/config`, headers: bearer(s.root.token), payload: { enabled: true } });
  expect(r.statusCode).toBe(200);
}

describe("workflow catalog", () => {
  it("syncs the catalog file (superadmin only) and is idempotent", async () => {
    const s = await setup();
    expect(s.sync).toMatchObject({ total: 3, inserted: 3, updated: 0, missing_dependencies: [] });
    expect((await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(s.admin.token), payload: {} })).statusCode).toBe(403);
    const again = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(s.root.token), payload: {} });
    expect(again.json()).toMatchObject({ inserted: 0, updated: 0, unchanged: 3 });
    // A new definition resets build status to 'built' (earlier test results no longer apply).
    await h.owner.query("UPDATE workflows SET build_status = 'engine_tested' WHERE id = 'MX-990'");
    const v2 = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(s.root.token), payload: { entries: fixtureCatalog("1.1.0") } });
    expect(v2.json()).toMatchObject({ updated: 3 });
    expect((await h.owner.query("SELECT build_status, version FROM workflows WHERE id = 'MX-990'")).rows[0]).toEqual({ build_status: "built", version: "1.1.0" });
    const invalid = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(s.root.token), payload: { entries: [{ id: "BAD" }] } });
    expect(invalid.statusCode).toBe(400);
  });

  it("lists with filters and returns the dependency closure", async () => {
    const s = await setup();
    const list = await h.app.inject({ method: "GET", url: "/v1/workflows?phase=9", headers: bearer(s.viewer.token) });
    expect(list.json().items.map((w: { id: string }) => w.id)).toContain("MX-991");
    expect(list.json().items.every((w: { phase: number }) => w.phase === 9)).toBe(true);
    const one = await h.app.inject({ method: "GET", url: "/v1/workflows/MX-991", headers: bearer(s.viewer.token) });
    expect(one.json().dependencies.map((d: { id: string }) => d.id).sort()).toEqual(["MX-990", "SW-990"]);
    expect(one.json().spec.config_schema).toBeTruthy();
    expect((await h.app.inject({ method: "GET", url: "/v1/workflows" })).statusCode).toBe(401);
  });
});

describe("per-brand config and runs", () => {
  it("versions config, validates it, and gates enabling behind approval", async () => {
    const s = await setup();
    const cfgUrl = `/v1/brands/${s.brand}/workflows/MX-990/config`;
    const def = await h.app.inject({ method: "GET", url: cfgUrl, headers: bearer(s.viewer.token) });
    expect(def.json()).toMatchObject({ enabled: false, config: { batch_size: 50 }, config_version: 0 });

    expect((await h.app.inject({ method: "PUT", url: cfgUrl, headers: bearer(s.admin.token), payload: { config: { batch_size: 9999 } } })).statusCode).toBe(400);
    const v1 = await h.app.inject({ method: "PUT", url: cfgUrl, headers: bearer(s.admin.token), payload: { config: { batch_size: 100 } } });
    expect(v1.statusCode).toBe(200);
    expect(v1.json().config).toMatchObject({ config_version: 1, enabled: false });

    // Runs are refused while disabled.
    const refused = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/workflow-runs`, headers: bearer(s.admin.token), payload: { workflow_id: "MX-990", trigger: "manual" } });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe("policy.workflow_disabled");

    const en = await h.app.inject({ method: "PUT", url: cfgUrl, headers: bearer(s.admin.token), payload: { enabled: true } });
    expect(en.statusCode).toBe(202);
    expect((await h.app.inject({ method: "GET", url: cfgUrl, headers: bearer(s.viewer.token) })).json().enabled).toBe(false);
    expect((await decideApproval(h, s.brand, en.json().approval_id, s.approver.token)).json().status).toBe("executed");
    const after = await h.app.inject({ method: "GET", url: cfgUrl, headers: bearer(s.viewer.token) });
    expect(after.json()).toMatchObject({ enabled: true, config_version: 2, config: { batch_size: 100 } });
    const hist = await h.app.inject({ method: "GET", url: `${cfgUrl}/history`, headers: bearer(s.viewer.token) });
    expect(hist.json().items.map((x: { config_version: number; enabled: boolean }) => [x.config_version, x.enabled])).toEqual([[2, true], [1, false]]);

    const run = await h.app.inject({ method: "POST", url: `/v1/brands/${s.brand}/workflow-runs`, headers: bearer(s.admin.token), payload: { workflow_id: "MX-990", trigger: "manual", input: { a: 1 } } });
    expect(run.statusCode).toBe(201);
    const wait = await h.app.inject({ method: "PATCH", url: `/v1/brands/${s.brand}/workflow-runs/${run.json().id}`, headers: bearer(s.admin.token), payload: { status: "waiting" } });
    expect(wait.json()).toMatchObject({ status: "waiting", finished_at: null });
    const fin = await h.app.inject({ method: "PATCH", url: `/v1/brands/${s.brand}/workflow-runs/${run.json().id}`, headers: bearer(s.admin.token), payload: { status: "succeeded", output: { sent: 3 } } });
    expect(fin.json()).toMatchObject({ status: "succeeded", output: { sent: 3 } });
    expect(fin.json().finished_at).toBeTruthy();
    const runs = await h.app.inject({ method: "GET", url: `/v1/brands/${s.brand}/workflow-runs?workflow_id=MX-990`, headers: bearer(s.viewer.token) });
    expect(runs.json().items).toHaveLength(1);
    expect(await auditActions(h, s.brand)).toEqual(expect.arrayContaining(["workflow.config_updated", "workflow.enabled", "workflow.run_refused", "workflow.run_started", "workflow.run_updated"]));

    const off = await h.app.inject({ method: "PUT", url: cfgUrl, headers: bearer(s.admin.token), payload: { enabled: false } });
    expect(off.json().config.enabled).toBe(false);
  });

  it("manual run: 409 when disabled, else a queued run handed to the engine queue", async () => {
    const s = await setup();
    const runUrl = `/v1/brands/${s.brand}/workflows/MX-990/run`;
    const disabled = await h.app.inject({ method: "POST", url: runUrl, headers: bearer(s.admin.token), payload: { input: { x: 1 } } });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json().error.code).toBe("workflow.disabled");
    expect(h.queue.take("workflows")).toHaveLength(0);

    await enable(s, "MX-990");
    const r = await h.app.inject({ method: "POST", url: runUrl, headers: bearer(s.admin.token), payload: { input: { x: 1 } } });
    expect(r.statusCode).toBe(202);
    const runId = r.json().run_id;
    const row = await h.owner.query("SELECT status, trigger, input, definition_hash FROM workflow_runs WHERE id = $1", [runId]);
    expect(row.rows[0]).toMatchObject({ status: "queued", trigger: "manual", input: { x: 1 } });
    expect(row.rows[0].definition_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(h.queue.take("workflows")).toEqual([{ queue: "workflows", name: "run", data: { runId, brandId: s.brand, workflowId: "MX-990" } }]);
    expect((await h.app.inject({ method: "POST", url: runUrl, headers: bearer(s.viewer.token), payload: {} })).statusCode).toBe(403);
  });

  it("a superadmin enables directly; config is brand-isolated", async () => {
    const s = await setup();
    const r = await h.app.inject({ method: "PUT", url: `/v1/brands/${s.brand}/workflows/MX-991/config`, headers: bearer(s.root.token), payload: { enabled: true } });
    expect(r.statusCode).toBe(200);
    expect(r.json().config).toMatchObject({ enabled: true, config: { tone: "friendly" } });
    const other = await createBrandB(h, "beta");
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${other}/workflows/MX-991/config`, headers: bearer(s.root.token) })).json().enabled).toBe(false);
    expect((await h.app.inject({ method: "GET", url: `/v1/brands/${other}/workflows/MX-991/config`, headers: bearer(s.admin.token) })).statusCode).toBe(403);
  });
});
