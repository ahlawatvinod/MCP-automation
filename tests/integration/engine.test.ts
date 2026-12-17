import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { engineTokenPayload } from "../../apps/api/src/auth.ts";
import { EngineHost } from "../../apps/api/src/engine/host.ts";
import { emitEvent } from "../../apps/api/src/engine/events.ts";
import { MX_DEFS } from "../../workflows/engine/index.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * The built-in workflow engine against the real API and Postgres: manual runs, the
 * disabled-workflow refusal, the event outbox, approval pause and resume, cron firing once
 * per minute, the engine principal's limits, and every MX workflow executed once.
 */
let h: Harness;
let host: EngineHost;
let sa: Awaited<ReturnType<typeof createUser>>;
let admin: Awaited<ReturnType<typeof createUser>>;
let brand: string;

const enable = (workflowId: string, b = brand) =>
  h.owner.query(
    "INSERT INTO workflow_configs (brand_id, workflow_id, enabled) VALUES ($1,$2,true) ON CONFLICT (brand_id, workflow_id) DO UPDATE SET enabled = true",
    [b, workflowId],
  );
const sandbox = (provider: string) =>
  h.owner.query("UPDATE integrations SET activation_state = 'sandbox' WHERE brand_id = $1 AND provider = $2", [brand, provider]);
const run = (id: string) => h.owner.query("SELECT * FROM workflow_runs WHERE id = $1", [id]).then((r) => r.rows[0]);
/** Executes every queued workflows job, including runs those runs queue, until none are left. */
async function drainQueue() {
  for (let i = 0; i < 20; i++) {
    const jobs = h.queue.take("workflows");
    if (jobs.length === 0) return;
    for (const j of jobs) if (j.name === "run") await host.executeRun(String(j.data.brandId), String(j.data.runId));
  }
}

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());

beforeEach(async () => {
  await resetDb(h.owner);
  sa = await createUser(h, "sa@engine.test", { superadmin: true });
  admin = await createUser(h, "admin@engine.test");
  brand = await createBrand(h, "engine-a");
  await addMember(h, admin.id, brand, "brand_admin");
  const sync = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(sa.token), payload: {} });
  expect(sync.statusCode).toBe(200);
  host = new EngineHost({ app: h.app, db: h.deps.db, queue: h.queue, now: () => h.clock.now, sleep: async () => undefined });
  h.queue.take();
});

describe("workflow engine (built-in, replaces n8n)", () => {
  it("refuses a manual run of a disabled workflow", async () => {
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/workflows/MX-001/run`, headers: bearer(admin.token), payload: {} });
    expect(r.statusCode).toBe(409);
    expect(h.queue.take("workflows")).toHaveLength(0);
  });

  it("runs an enabled workflow end to end through the API and records the run", async () => {
    await enable("MX-001");
    const r = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/workflows/MX-001/run`, headers: bearer(admin.token), payload: {} });
    expect(r.statusCode).toBe(202);
    const runId = r.json().run_id;
    await drainQueue();
    const row = await run(runId);
    expect(row.status).toBe("succeeded");
    expect(row.finished_at).not.toBeNull();
    expect(row.attempts).toBe(1);
    // Running it again is a no-op: finished runs are never re-executed.
    expect(await host.executeRun(brand, runId)).toBeNull();
  });

  it("starts subscribing workflows from the event outbox exactly once", async () => {
    await enable("MX-029");
    const contact = await h.owner.query("INSERT INTO contacts (brand_id, phone_e164, wa_id) VALUES ($1,'+919800000001','919800000001') RETURNING id", [brand]);
    const conv = await h.owner.query("INSERT INTO conversations (brand_id, contact_id) VALUES ($1,$2) RETURNING id", [brand, contact.rows[0].id]);
    await h.deps.db.brand(brand, (tx) =>
      emitEvent(tx, brand, "message.inbound", { conversation_id: conv.rows[0].id, contactId: contact.rows[0].id, message_id: crypto.randomUUID(), text: "STOP", handled_by: "none", consent_recorded: false }),
    );
    expect(await host.drainEvents()).toBe(1);
    expect(await host.drainEvents()).toBe(0);
    await drainQueue();
    const runs = await h.owner.query("SELECT status, trigger, trigger_event FROM workflow_runs WHERE brand_id = $1", [brand]);
    expect(runs.rows).toEqual([{ status: "succeeded", trigger: "event", trigger_event: "message.inbound" }]);
    // STOP routed by MX-029: the contact is opted out through the API (consent event recorded).
    const c = await h.owner.query("SELECT opted_out_at FROM contacts WHERE id = $1", [contact.rows[0].id]);
    expect(c.rows[0].opted_out_at).not.toBeNull();
  });

  it("does not start workflows for another brand's event or a disabled workflow", async () => {
    const other = await createBrand(h, "engine-b");
    await enable("MX-029", other);
    await h.deps.db.brand(brand, (tx) => emitEvent(tx, brand, "message.inbound", { conversation_id: crypto.randomUUID(), contactId: crypto.randomUUID(), message_id: crypto.randomUUID(), text: "hi" }));
    await host.drainEvents();
    expect(h.queue.take("workflows")).toHaveLength(0);
  });

  it("is blocked by policy when the Page integration is disabled", async () => {
    await enable("MX-074");
    const ch = await h.owner.query("INSERT INTO channel_accounts (brand_id, kind, external_id) VALUES ($1,'facebook_page','page-0') RETURNING id", [brand]);
    const post = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/social/posts`, headers: bearer(admin.token), payload: { channel_account_id: ch.rows[0].id, content: "Hello" } });
    const start = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/workflows/MX-074/run`, headers: bearer(admin.token), payload: { input: { post_id: post.json().id } } });
    await drainQueue();
    const row = await run(start.json().run_id);
    expect(row.status).toBe("blocked");
    expect(row.error.code).toBe("policy.integration_disabled");
  });

  it("pauses at an approval gate and resumes after a person approves", async () => {
    await enable("MX-074");
    await sandbox("meta_graph");
    const ch = await h.owner.query("INSERT INTO channel_accounts (brand_id, kind, external_id) VALUES ($1,'facebook_page','page-1') RETURNING id", [brand]);
    const post = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/social/posts`, headers: bearer(admin.token), payload: { channel_account_id: ch.rows[0].id, content: "Hello" } });
    expect(post.statusCode).toBe(201);
    const postId = post.json().id;

    const start = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/workflows/MX-074/run`, headers: bearer(admin.token), payload: { input: { post_id: postId } } });
    const runId = start.json().run_id;
    await drainQueue();
    let row = await run(runId);
    expect(row.status).toBe("awaiting_approval");
    expect(row.approval_id).toBeTruthy();
    expect(row.state).toBeTruthy();

    // Not decided yet: tick and execute leave it waiting.
    expect((await host.tick()).resumed).toBe(0);
    expect(await host.executeRun(brand, runId)).toBeNull();

    const d = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${row.approval_id}/decision`, headers: bearer(admin.token), payload: { decision: "approve" } });
    expect(d.statusCode).toBe(200);
    expect((await host.tick()).resumed).toBe(1);
    await drainQueue();
    row = await run(runId);
    expect(row.status).toBe("succeeded");
    expect(row.state).toBeNull();
    // Sandbox: the approved post is a dry run, Meta is never called.
    expect(h.meta.calls.filter((c) => c.method === "publishPagePost")).toHaveLength(0);
  });

  it("ends blocked when the approval is rejected", async () => {
    await enable("MX-074");
    await sandbox("meta_graph");
    const ch = await h.owner.query("INSERT INTO channel_accounts (brand_id, kind, external_id) VALUES ($1,'facebook_page','page-2') RETURNING id", [brand]);
    const post = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/social/posts`, headers: bearer(admin.token), payload: { channel_account_id: ch.rows[0].id, content: "Hi" } });
    const start = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/workflows/MX-074/run`, headers: bearer(admin.token), payload: { input: { post_id: post.json().id } } });
    await drainQueue();
    const row = await run(start.json().run_id);
    expect(row.status).toBe("awaiting_approval");
    await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${row.approval_id}/decision`, headers: bearer(admin.token), payload: { decision: "reject" } });
    await host.tick();
    await drainQueue();
    expect((await run(row.id)).status).toBe("blocked");
  });

  it("fires a cron workflow once per minute in the brand's timezone", async () => {
    await enable("MX-001"); // */5 * * * *
    h.clock.now = new Date("2026-12-17T10:05:20Z");
    expect((await host.tick()).fired).toBe(1);
    expect((await host.tick()).fired).toBe(0);
    h.clock.now = new Date("2026-12-17T10:06:00Z");
    expect((await host.tick()).fired).toBe(0);
    h.clock.now = new Date("2026-12-17T10:10:01Z");
    expect((await host.tick()).fired).toBe(1);
  });

  it("gives the engine a brand-bound principal that can never decide approvals", async () => {
    const other = await createBrand(h, "engine-c");
    const token = h.app.jwt.sign(engineTokenPayload(brand, "MX-001"), { expiresIn: "5m" });
    const cross = await h.app.inject({ method: "GET", url: `/v1/brands/${other}/contacts`, headers: bearer(token) });
    expect(cross.statusCode).toBe(403);
    const ap = await h.owner.query(
      `INSERT INTO approval_requests (brand_id, action, category, risk, title, payload, payload_hash, requested_by_kind, requested_by_id, required_approvals, expires_at)
       VALUES ($1,'social.publish','publish','medium','t','{}','x','user','u',1, now() + interval '1 day') RETURNING id`,
      [brand],
    );
    const dec = await h.app.inject({ method: "POST", url: `/v1/brands/${brand}/approvals/${ap.rows[0].id}/decision`, headers: bearer(token), payload: { decision: "approve" } });
    expect(dec.statusCode).toBe(403);
  });

  it("executes every MX workflow against the real API without an engine or code failure", async () => {
    for (const d of MX_DEFS) await enable(d.id);
    const outcomes: Record<string, string> = {};
    const codeFailures: string[] = [];
    for (const d of MX_DEFS) {
      const runId = await host.startRun(brand, d.id, "manual", {});
      expect(runId).toBeTruthy();
      h.queue.take("workflows");
      const r = await host.executeRun(brand, runId!);
      outcomes[d.id] = r?.status ?? "none";
      if (process.env.ENGINE_DEBUG && r?.status === "failed") console.log(`${d.id} ${r.error?.code} ${r.error?.message?.slice(0, 200)}`);
      // Missing inputs or 4xx answers are legitimate outcomes; a crash inside the engine or a step is not.
      if (r?.status === "failed" && /^(step\.error|engine\.)/.test(r.error?.code ?? "")) codeFailures.push(`${d.id}: ${r.error?.code} ${r.error?.message}`);
    }
    expect(codeFailures).toEqual([]);
    const counts = Object.values(outcomes).reduce<Record<string, number>>((a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }), {});
    console.log("engine outcomes for 120 workflows against the real API:", counts);
    expect(Object.keys(outcomes)).toHaveLength(120);
    // Nothing reached Meta: brand integrations are disabled.
    expect(h.meta.calls.filter((c) => c.method !== "whoAmI")).toEqual([]);
  });
});
