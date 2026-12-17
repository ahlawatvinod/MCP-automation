import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { EngineHost } from "../../apps/api/src/engine/host.ts";
import { emitEvent } from "../../apps/api/src/engine/events.ts";
import { MikxxClient } from "../../apps/mcp/src/client.ts";
import { createMcpServer } from "../../apps/mcp/src/server.ts";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * Custom workflows end to end: create through MCP → visible in the dashboard list with its
 * creator, version and audit trail; versioning; approval-gated enabling (requester cannot
 * approve); runs of the approved version only; approval steps; retries; cron and event
 * triggers; brand isolation; and the live counter stream.
 */
let h: Harness;
let apiUrl: string;
let host: EngineHost;
let sa: Awaited<ReturnType<typeof createUser>>;
let admin: Awaited<ReturnType<typeof createUser>>;
let approver: Awaited<ReturnType<typeof createUser>>;
let brand: string;
let other: string;
let mcpKey: string;

const SCOPES = ["brand.read", "workflows.read", "workflows.manage", "workflows.run", "approvals.read", "approvals.request", "contacts.read", "contacts.write", "audit.read"];
const DEF = {
  trigger: { type: "manual" },
  inputs: { note: "string" },
  steps: [
    { type: "call", api: "contactsList", query: { limit: 5 }, label: "Load contacts" },
    { type: "set", var: "count", value: "{{last.items}}", label: "Remember" },
    { type: "stop", status: "succeeded", reason: "nothing to do", when: { path: "input.note", op: "eq", value: "stop" } },
    { type: "call", api: "contactsCreate", body: { phone: "+919800000077", name: "{{input.note}}" }, label: "Create test contact" },
  ],
};

const api = (method: string, url: string, token: string, payload?: unknown) =>
  h.app.inject({ method: method as "GET", url, headers: bearer(token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const decide = (approvalId: string, token: string, b = brand) => api("POST", `/v1/brands/${b}/approvals/${approvalId}/decision`, token, { decision: "approve" });
const run = (id: string) => h.owner.query("SELECT * FROM workflow_runs WHERE id = $1", [id]).then((r) => r.rows[0]);
async function drain() {
  for (let i = 0; i < 20; i++) {
    const jobs = h.queue.take("workflows");
    if (!jobs.length) return;
    for (const j of jobs) if (j.name === "run") await host.executeRun(String(j.data.brandId), String(j.data.runId));
  }
}
async function mcp() {
  const server = createMcpServer(new MikxxClient({ baseUrl: apiUrl, apiKey: mcpKey }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cw-test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

beforeAll(async () => {
  h = await startHarness();
  apiUrl = await h.app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => h.close());

beforeEach(async () => {
  await resetDb(h.owner);
  sa = await createUser(h, "sa@cw.test", { superadmin: true });
  admin = await createUser(h, "admin@cw.test");
  approver = await createUser(h, "approver@cw.test");
  brand = await createBrand(h, "cw-a");
  other = await createBrand(h, "cw-b");
  await addMember(h, admin.id, brand, "brand_admin");
  await addMember(h, approver.id, brand, "approver");
  expect((await api("POST", "/v1/admin/workflows/sync", sa.token, {})).statusCode).toBe(200);
  const k = await api("POST", `/v1/brands/${brand}/api-keys`, sa.token, { name: "mcp", client_kind: "mcp", scopes: SCOPES });
  expect(k.statusCode).toBe(201);
  mcpKey = k.json().key;
  host = new EngineHost({ app: h.app, db: h.deps.db, queue: h.queue, now: () => h.clock.now, sleep: async () => undefined });
  h.queue.take();
});

describe("custom workflows", () => {
  it("MCP-created workflows appear in the dashboard with creator, version and audit history", async () => {
    const client = await mcp();
    const created = await client.callTool({ name: "mikxx_custom_workflow_create", arguments: { name: "Contact digest", category: "crm", definition: DEF } });
    const data = (created.structuredContent as { status: string; data: Record<string, unknown> }).data;
    expect((created.structuredContent as { status: string }).status).toBe("ok");
    expect(data.id).toBe("CW-0001");
    expect(data.status).toBe("draft");
    expect(data.created_via).toBe("mcp");

    const dash = await api("GET", `/v1/brands/${brand}/workflow-dashboard`, admin.token);
    expect(dash.statusCode).toBe(200);
    const body = dash.json();
    expect(body.counts.catalog).toBe(136);
    expect(body.counts.custom).toBe(1);
    const row = body.items.find((i: { id: string }) => i.id === "CW-0001");
    expect(row).toMatchObject({ kind: "custom", name: "Contact digest", status: "draft", version: "v1", created_via: "mcp" });
    expect(row.created_by).toMatch(/^mcp:/);

    // Edit through MCP → version 2, history kept.
    const edited = await client.callTool({ name: "mikxx_custom_workflow_update", arguments: { workflow_id: "CW-0001", definition: { ...DEF, steps: DEF.steps.slice(0, 2) }, change_note: "shorter" } });
    expect((edited.structuredContent as { data: { current_version: number } }).data.current_version).toBe(2);
    const detail = await api("GET", `/v1/brands/${brand}/custom-workflows/CW-0001`, admin.token);
    expect(detail.json().versions.map((v: { version: number; created_via: string }) => [v.version, v.created_via])).toEqual([[2, "mcp"], [1, "mcp"]]);
    const audit = await h.owner.query("SELECT action, actor_kind FROM audit_log WHERE target_id = 'CW-0001' ORDER BY id");
    expect(audit.rows).toEqual([
      { action: "custom_workflow.created", actor_kind: "mcp" },
      { action: "custom_workflow.updated", actor_kind: "mcp" },
    ]);

    // The MCP dashboard tool sees the same row.
    const listed = await client.callTool({ name: "mikxx_workflows_dashboard", arguments: { kind: "custom" } });
    expect((listed.structuredContent as { data: { items: { id: string }[] } }).data.items.map((i) => i.id)).toEqual(["CW-0001"]);
    await client.close();
  });

  it("rejects invalid definitions with precise errors and denied endpoints", async () => {
    const bad = await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, {
      name: "Bad",
      definition: { trigger: { type: "cron", cron: "every day" }, steps: [{ type: "call", api: "kbDelete", params: { id: "x" } }] },
    });
    expect(bad.statusCode).toBe(400);
    const paths = bad.json().error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["trigger", "steps.0.api"]));
    const v = await api("POST", "/v1/workflow-builder/validate", admin.token, { definition: DEF });
    expect(v.json().valid).toBe(true);
    expect(v.json().steps_text[0]).toMatch(/SW-001/);
  });

  it("enabling from MCP needs a person's approval; the requester cannot approve; runs use the approved version", async () => {
    const client = await mcp();
    await client.callTool({ name: "mikxx_custom_workflow_create", arguments: { name: "Digest", definition: DEF } });
    const req = await client.callTool({ name: "mikxx_custom_workflow_request_enable", arguments: { workflow_id: "CW-0001", justification: "test" } });
    const sc = req.structuredContent as { status: string; approval?: { approval_id: string } };
    expect(sc.status).toBe("approval_required");
    const approvalId = sc.approval!.approval_id;

    // Not enabled yet: runs refused.
    const refused = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/run`, admin.token, { input: {} });
    expect(refused.statusCode).toBe(409);
    const dash1 = (await api("GET", `/v1/brands/${brand}/workflow-dashboard?status=pending_approval`, admin.token)).json();
    expect(dash1.items.map((i: { id: string }) => i.id)).toEqual(["CW-0001"]);

    // The brand admin asks too → the same request is pending (one per target).
    const dup = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/enable`, admin.token, {});
    expect(dup.statusCode).toBe(409);

    // An approver (a different person) approves → enabled at version 1.
    const ok = await decide(approvalId, approver.token);
    expect(ok.statusCode).toBe(200);
    const d = (await api("GET", `/v1/brands/${brand}/custom-workflows/CW-0001`, admin.token)).json();
    expect(d).toMatchObject({ status: "enabled", enabled_version: 1, current_version: 1 });

    // Edit after enabling: version 2 exists but runs keep using version 1.
    await api("PATCH", `/v1/brands/${brand}/custom-workflows/CW-0001`, admin.token, { definition: { ...DEF, steps: DEF.steps.slice(0, 2) } });
    const r = await client.callTool({ name: "mikxx_workflows_run", arguments: { workflow_id: "CW-0001", input: { note: "Synthetic" } } });
    const runId = (r.structuredContent as { data: { run_id: string } }).data.run_id;
    await drain();
    const row = await run(runId);
    expect(row).toMatchObject({ status: "succeeded", workflow_version: 1, trigger: "manual" });
    const contact = await h.owner.query("SELECT name FROM contacts WHERE brand_id = $1 AND phone_e164 = '+919800000077'", [brand]);
    expect(contact.rows).toEqual([{ name: "Synthetic" }]);

    // The run detail has duration and history; the dashboard shows the activity.
    const det = (await api("GET", `/v1/brands/${brand}/workflow-runs/${runId}`, admin.token)).json();
    expect(det.duration_ms).toBeGreaterThanOrEqual(0);
    expect(det.activity.map((a: { action: string }) => a.action)).toContain("workflow.run_queued");
    const dash2 = (await api("GET", `/v1/brands/${brand}/workflow-dashboard?q=digest`, admin.token)).json();
    expect(dash2.items[0]).toMatchObject({ id: "CW-0001", status: "enabled", activity: "succeeded", last_run_status: "succeeded", runs_7d: 1 });
    expect(dash2.items[0].integrations).toEqual(["internal"]);
    await client.close();
  });

  it("superadmin enables directly; conditional stop; approval step pauses the run until a person approves", async () => {
    const def = {
      trigger: { type: "manual" },
      steps: [
        { type: "approval", label: "Manager approves the import" },
        { type: "call", api: "contactsCreate", body: { phone: "+919800000088", name: "After approval" } },
      ],
    };
    const c = await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Gated", definition: def });
    expect(c.statusCode).toBe(201);
    const en = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/enable`, sa.token, {});
    expect(en.statusCode).toBe(200);
    expect(en.json().status).toBe("enabled");

    const r = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/run`, admin.token, { input: {} });
    expect(r.statusCode).toBe(202);
    await drain();
    let row = await run(r.json().run_id);
    expect(row.status).toBe("awaiting_approval");
    const ap = await h.owner.query("SELECT id, action, requested_by_kind FROM approval_requests WHERE id = $1", [row.approval_id]);
    expect(ap.rows[0]).toMatchObject({ action: "workflow.step_approval", requested_by_kind: "workflow" });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM contacts WHERE phone_e164 = '+919800000088'")).rows[0].n).toBe(0);

    expect((await decide(row.approval_id, approver.token)).statusCode).toBe(200);
    await host.tick();
    await drain();
    row = await run(r.json().run_id);
    expect(row.status).toBe("succeeded");
    expect((await h.owner.query("SELECT count(*)::int AS n FROM contacts WHERE phone_e164 = '+919800000088'")).rows[0].n).toBe(1);

    // Only the engine for that run may ask for a step approval.
    const forged = await api("POST", `/v1/brands/${brand}/workflow-runs/${row.id}/approval-request`, admin.token, { step: 1, title: "x" });
    expect(forged.statusCode).toBe(403);
  });

  it("retries a failed run with the same input, and fires cron and event triggers of enabled versions only", async () => {
    // A call that fails (404 for a missing contact) → failed run → retry.
    const failing = { trigger: { type: "manual" }, steps: [{ type: "call", api: "contactGet", params: { id: "{{input.contact_id}}" } }] };
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Fails", definition: failing });
    await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/enable`, sa.token, {});
    const r = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/run`, admin.token, { input: { contact_id: crypto.randomUUID() } });
    await drain();
    const failed = await run(r.json().run_id);
    expect(failed.status).toBe("failed");
    const retry = await api("POST", `/v1/brands/${brand}/workflow-runs/${failed.id}/retry`, admin.token, {});
    expect(retry.statusCode).toBe(202);
    const again = await run(retry.json().run_id);
    expect(again.input.retry_of).toBe(failed.id);
    expect(again.trigger).toBe("retry");
    const notRetryable = await api("POST", `/v1/brands/${brand}/workflow-runs/${retry.json().run_id}/retry`, admin.token, {});
    expect(notRetryable.statusCode).toBe(422);
    h.queue.take();

    // Cron: every minute; a draft (not enabled) cron workflow never fires.
    const cronDef = { trigger: { type: "cron", cron: "* * * * *" }, steps: [{ type: "call", api: "contactsList" }] };
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Every minute", definition: cronDef });
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Draft cron", definition: cronDef });
    await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0002/enable`, sa.token, {});
    const t1 = await host.tick();
    expect(t1.fired).toBe(1);
    expect((await host.tick()).fired).toBe(0); // same minute: never twice
    await drain();
    const cronRuns = await h.owner.query("SELECT workflow_id, status, trigger FROM workflow_runs WHERE trigger = 'cron'");
    expect(cronRuns.rows).toEqual([{ workflow_id: "CW-0002", status: "succeeded", trigger: "cron" }]);

    // Event: lead.created starts the enabled subscriber.
    const evDef = { trigger: { type: "event", event: "lead.created" }, steps: [{ type: "call", api: "leadsList" }] };
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "On lead", definition: evDef });
    await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0004/enable`, sa.token, {});
    await h.deps.db.brand(brand, (tx) => emitEvent(tx, brand, "lead.created", { lead_id: crypto.randomUUID() }));
    await host.drainEvents();
    await drain();
    const ev = await h.owner.query("SELECT workflow_id, status, trigger_event FROM workflow_runs WHERE trigger = 'event'");
    expect(ev.rows).toEqual([{ workflow_id: "CW-0004", status: "succeeded", trigger_event: "lead.created" }]);
  });

  it("keeps brands apart: another brand's users and keys cannot see or run CW workflows", async () => {
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Private", definition: DEF });
    const outsider = await createUser(h, "out@cw.test");
    await addMember(h, outsider.id, other, "brand_admin");
    expect((await api("GET", `/v1/brands/${brand}/custom-workflows/CW-0001`, outsider.token)).statusCode).toBe(403);
    // Same id in the other brand is a different (absent) workflow.
    expect((await api("GET", `/v1/brands/${other}/custom-workflows/CW-0001`, outsider.token)).statusCode).toBe(404);
    const dash = (await api("GET", `/v1/brands/${other}/workflow-dashboard?kind=custom`, outsider.token)).json();
    expect(dash.items).toEqual([]);
    // RLS: brand B's context sees no rows of brand A.
    const rows = await h.deps.db.brand(other, (tx) => tx.query("SELECT id FROM custom_workflows"));
    expect(rows.rows).toEqual([]);
    // A viewer may read but not create.
    const viewer = await createUser(h, "viewer@cw.test");
    await addMember(h, viewer.id, brand, "viewer");
    expect((await api("GET", `/v1/brands/${brand}/custom-workflows/CW-0001`, viewer.token)).statusCode).toBe(200);
    expect((await api("POST", `/v1/brands/${brand}/custom-workflows`, viewer.token, { name: "x", definition: DEF })).statusCode).toBe(403);
    // Versions are append-only for the app role.
    await expect(h.deps.db.brand(brand, (tx) => tx.query("UPDATE custom_workflow_versions SET name = 'x'"))).rejects.toThrow(/permission denied/);
  });

  it("duplicates and archives, and streams live counters", async () => {
    await api("POST", `/v1/brands/${brand}/custom-workflows`, admin.token, { name: "Original", definition: DEF });
    const dup = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/duplicate`, admin.token, {});
    expect(dup.statusCode).toBe(201);
    expect(dup.json()).toMatchObject({ id: "CW-0002", name: "Original (copy)", status: "draft", duplicated_from: "CW-0001 v1" });
    const ar = await api("POST", `/v1/brands/${brand}/custom-workflows/CW-0001/archive`, admin.token, {});
    expect(ar.json().status).toBe("archived");
    const edit = await api("PATCH", `/v1/brands/${brand}/custom-workflows/CW-0001`, admin.token, { name: "x" });
    expect(edit.statusCode).toBe(422);
    const dash = (await api("GET", `/v1/brands/${brand}/workflow-dashboard?kind=custom`, admin.token)).json();
    expect(dash.items.map((i: { id: string }) => i.id)).toEqual(["CW-0002"]);

    const ctrl = new AbortController();
    const res = await fetch(`${apiUrl}/v1/brands/${brand}/live`, { headers: bearer(admin.token), signal: ctrl.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("event: counters");
    const snap = JSON.parse(text.split("data: ")[1]!.split("\n")[0]!);
    expect(snap).toMatchObject({ custom_workflows: 1, runs_active: 0 });
    ctrl.abort();
    // Another brand's member cannot open the stream.
    const outsider = await createUser(h, "o2@cw.test");
    await addMember(h, outsider.id, other, "viewer");
    const denied = await fetch(`${apiUrl}/v1/brands/${brand}/live`, { headers: bearer(outsider.token) });
    expect(denied.status).toBe(403);
  });
});
