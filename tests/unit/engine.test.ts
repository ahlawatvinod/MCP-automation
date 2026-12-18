import { describe, expect, it } from "vitest";
import { branch, call, code, type Def, each, gate, sub, subTrigger, wait } from "../../workflows/catalog/dsl.ts";
import { block, done } from "../../workflows/catalog/lib.ts";
import { getDef } from "../../workflows/catalog/index.ts";
import {
  type ApiPort,
  cronMatches,
  dueWorkflows,
  CUSTOM_ONLY_EVENTS,
  EVENT_NAMES,
  type HttpMethod,
  parseCron,
  runWorkflow,
  StopWorkflow,
  triggerOf,
  workflowsForEvent,
} from "../../workflows/engine/index.ts";

const BRAND = "00000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-17T06:30:00Z");

type Reply = { status: number; body: unknown } | ((method: string, path: string, body: unknown) => { status: number; body: unknown });
function api(routes: Record<string, Reply | Reply[]>) {
  const calls: { method: HttpMethod; path: string; query?: Record<string, string>; body?: unknown }[] = [];
  const port: ApiPort = {
    async request(method, path, opts) {
      calls.push({ method, path, query: opts.query, body: opts.body });
      const key = `${method} ${path.replace(`/v1/brands/${BRAND}`, "")}`;
      let r = routes[key];
      if (Array.isArray(r)) r = r.length > 1 ? r.shift()! : r[0]!;
      if (!r) return { status: 404, body: { error: { code: "not_found", message: key } } };
      return typeof r === "function" ? r(method, path, opts.body) : r;
    },
  };
  return { port, calls };
}

const T = (id: string, flow: Def["flow"], extra: Partial<Def> = {}): Def => ({ id, name: id, phase: 1, category: "test", description: "test workflow", trigger: subTrigger(), flow, integrations: ["internal"], ...extra });
function defs(...list: Def[]) {
  const m = new Map(list.map((d) => [d.id, d]));
  return (id: string) => m.get(id) ?? getDef(id);
}
const base = (a: ApiPort, d: (id: string) => Def | undefined) => ({ brandId: BRAND, input: {}, trigger: "manual", api: a, now: () => NOW, sleep: async () => {}, defs: d });

describe("engine: steps", () => {
  it("call sets last, fills {id} from the input, sends query and the previous result as body", async () => {
    const { port, calls } = api({
      "GET /contacts/c-1": { status: 200, body: { id: "c-1", name: "Asha" } },
      "POST /contacts/c-1/activities": { status: 201, body: { id: "a-1" } },
    });
    const d = T("T-CALL", [
      call("contactGet", "load", () => ({ query: { expand: "consent", skip: undefined } })),
      code("make body", (c) => ({ type: "note", text: `hi ${c.last.name}` })),
      call("activitiesCreate", "log", (c) => ({ params: { id: c.results.contactGet.id } })),
    ]);
    const r = await runWorkflow("T-CALL", { ...base(port, defs(d)), input: { contactId: "c-1" } });
    expect(r.status).toBe("succeeded");
    expect(r.output).toEqual({ id: "a-1" });
    expect(calls[0]).toMatchObject({ method: "GET", path: `/v1/brands/${BRAND}/contacts/c-1`, query: { expand: "consent" } });
    expect(calls[1]).toMatchObject({ method: "POST", body: { type: "note", text: "hi Asha" } });
  });

  it("branch runs its step only when the condition holds", async () => {
    const { port, calls } = api({ "GET /healthz": { status: 200, body: { ok: true } } });
    const d = T("T-BR", [branch("never", () => false, call("health", "skip")), branch("always", () => true, call("health", "run")), code("out", (c) => ({ last: c.last }))]);
    const r = await runWorkflow("T-BR", base(port, defs(d)));
    expect(calls).toHaveLength(1);
    expect(r.output).toEqual({ last: { ok: true } });
  });

  it("sub runs a sub-workflow with its own input; its output becomes last", async () => {
    const { port } = api({});
    const child = T("T-CHILD", [code("double", (c) => ({ n: c.input.n * 2, inherited: c.config.k }))], { config: { k: "child-default" } });
    const parent = T("T-PARENT", [sub("T-CHILD", "double", () => ({ n: 21 })), code("wrap", (c) => ({ got: c.last, byId: c.results["T-CHILD"].n }))], { config: { k: "parent" } });
    const r = await runWorkflow("T-PARENT", base(port, defs(parent, child)));
    expect(r.output).toEqual({ got: { n: 42, inherited: "parent" }, byId: 42 });
  });

  it("each runs a call per item and records blocked items without stopping", async () => {
    let n = 0;
    const { port } = api({
      "POST /messages/send": () => (++n === 2 ? { status: 422, body: { error: { code: "policy.no_consent", message: "no" } } } : { status: 200, body: { message_id: `m${n}` } }),
    });
    const d = T("T-EACH", [each("contact", () => ["a", "b", "c"], call("messageSend", "send", (c) => ({ body: { contact_id: c.vars.item } })))]);
    const r = await runWorkflow("T-EACH", base(port, defs(d)));
    expect(r.status).toBe("succeeded");
    expect(r.output).toEqual([{ message_id: "m1" }, { blocked: "policy.no_consent" }, { message_id: "m3" }]);
  });

  it("StopWorkflow ends the run early as succeeded or blocked", async () => {
    const { port } = api({});
    const ok = T("T-DONE", [code("stop", () => done("nothing to do")), code("never", () => ({ ran: true }))]);
    const no = T("T-BLOCK", [code("stop", () => block("rule.says_no"))]);
    const raw = T("T-RAW", [code("stop", () => { throw new StopWorkflow("blocked", "raw.reason"); })]);
    expect(await runWorkflow("T-DONE", base(port, defs(ok)))).toMatchObject({ status: "succeeded", output: { reason: "nothing to do" } });
    expect(await runWorkflow("T-BLOCK", base(port, defs(no)))).toMatchObject({ status: "blocked", error: { code: "rule.says_no" } });
    expect(await runWorkflow("T-RAW", base(port, defs(raw)))).toMatchObject({ status: "blocked", error: { code: "raw.reason" } });
  });

  it("a step bug (TypeError) fails the run with step.error", async () => {
    const { port } = api({});
    const d = T("T-BUG", [code("bug", (c) => c.last.missing.deeper)]);
    const r = await runWorkflow("T-BUG", base(port, defs(d)));
    expect(r.status).toBe("failed");
    expect(r.error?.code).toBe("step.error");
    expect(r.error?.message).toMatch(/TypeError/);
  });
});

describe("engine: API answers", () => {
  it("422 policy.* ends the run as blocked with the reason, without retrying", async () => {
    const { port, calls } = api({ "POST /messages/send": { status: 422, body: { error: { code: "policy.window_closed", message: "24h window closed" } } } });
    const d = T("T-422", [call("messageSend", "send", () => ({ body: { contact_id: "c" } })), code("never", () => ({ sent: true }))]);
    const r = await runWorkflow("T-422", base(port, defs(d)));
    expect(r).toMatchObject({ status: "blocked", error: { code: "policy.window_closed" } });
    expect(calls).toHaveLength(1);
  });

  it("5xx is retried twice, then the run fails and is marked failed", async () => {
    const { port, calls } = api({ "GET /healthz": { status: 503, body: { error: { code: "unavailable", message: "down" } } }, "PATCH /workflow-runs/run-1": { status: 200, body: {} } });
    const slept: number[] = [];
    const d = T("T-500", [call("health", "probe")]);
    const r = await runWorkflow("T-500", { ...base(port, defs(d)), runId: "run-1", sleep: async (ms) => void slept.push(ms) });
    expect(r.status).toBe("failed");
    expect(r.error?.code).toBe("unavailable");
    expect(calls.filter((c) => c.path === "/healthz")).toHaveLength(3);
    expect(slept).toEqual([250, 500]);
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", path: `/v1/brands/${BRAND}/workflow-runs/run-1`, body: { status: "failed" } });
  });

  it("a 5xx that recovers on retry succeeds", async () => {
    const { port } = api({ "GET /healthz": [{ status: 502, body: {} }, { status: 200, body: { ok: true } }] });
    const r = await runWorkflow("T-RETRY", base(port, defs(T("T-RETRY", [call("health", "probe")]))));
    expect(r).toMatchObject({ status: "succeeded", output: { ok: true } });
  });

  it("other 4xx fail the run; a disabled-workflow answer blocks it", async () => {
    const a = api({ "GET /healthz": { status: 400, body: { error: { code: "bad_request", message: "nope" } } } });
    expect(await runWorkflow("T-400", base(a.port, defs(T("T-400", [call("health", "probe")]))))).toMatchObject({ status: "failed", error: { code: "bad_request" } });
    const b = api({ "POST /workflow-runs": { status: 409, body: { error: { code: "workflow.disabled", message: "Workflow is disabled for this brand" } } } });
    expect(await runWorkflow("T-409", base(b.port, defs(T("T-409", [call("runsCreate", "start", () => ({ body: {} }))]))))).toMatchObject({ status: "blocked", error: { code: "workflow.disabled" } });
  });
});

describe("engine: approvals and waits", () => {
  const routes = () => ({
    "POST /campaigns/k-1/request-launch": { status: 202, body: { approval_required: true, approval_id: "ap-1" } },
  });
  const flow = T("T-GATE", [call("campaignRequestLaunch", "launch", () => ({ params: { id: "k-1" }, body: {} })), gate(), code("after", (c) => ({ continued: true, result: c.last }))]);

  it("pauses at the gate after a 202 and resumes when approved", async () => {
    const { port } = api(routes());
    const first = await runWorkflow("T-GATE", base(port, defs(flow)));
    expect(first).toMatchObject({ status: "awaiting_approval", approvalId: "ap-1" });
    const state = JSON.parse(JSON.stringify(first.state)); // must survive storage
    const second = await runWorkflow("T-GATE", { ...base(port, defs(flow)), resume: { state, approval: { id: "ap-1", status: "approved" } } });
    expect(second).toMatchObject({ status: "succeeded", output: { continued: true } });
  });

  it("ends as blocked when the approval is rejected or expired", async () => {
    const { port } = api(routes());
    const first = await runWorkflow("T-GATE", base(port, defs(flow)));
    for (const status of ["rejected", "expired"] as const) {
      const r = await runWorkflow("T-GATE", { ...base(port, defs(flow)), resume: { state: first.state, approval: { id: "ap-1", status } } });
      expect(r).toMatchObject({ status: "blocked", error: { code: `approval.${status}` } });
    }
  });

  it("reads the approval itself when no decision is passed, and keeps waiting while pending", async () => {
    const { port } = api({ ...routes(), "GET /approvals/ap-1": [{ status: 200, body: { id: "ap-1", status: "pending" } }, { status: 200, body: { id: "ap-1", status: "executed", result: { launched: true } } }] });
    const first = await runWorkflow("T-GATE", base(port, defs(flow)));
    const again = await runWorkflow("T-GATE", { ...base(port, defs(flow)), resume: { state: first.state } });
    expect(again.status).toBe("awaiting_approval");
    const done2 = await runWorkflow("T-GATE", { ...base(port, defs(flow)), resume: { state: again.state } });
    expect(done2).toMatchObject({ status: "succeeded", output: { continued: true, result: { launched: true } } });
  });

  it("resumes a gate nested in a sub-workflow (SW-007)", async () => {
    const { port } = api({});
    const d = T("T-NESTED", [sub("SW-007", "await", () => ({ approval_id: "ap-9" })), code("after", (c) => ({ status: c.last.approval_status }))]);
    const first = await runWorkflow("T-NESTED", base(port, defs(d)));
    expect(first).toMatchObject({ status: "awaiting_approval", approvalId: "ap-9" });
    const r = await runWorkflow("T-NESTED", { ...base(port, defs(d)), resume: { state: first.state, approval: { id: "ap-9", status: "approved" } } });
    expect(r).toMatchObject({ status: "succeeded", output: { status: "approved" } });
  });

  it("a gate without a pending approval is a no-op", async () => {
    const { port } = api({});
    const r = await runWorkflow("T-NOGATE", base(port, defs(T("T-NOGATE", [gate(), code("x", () => ({ ok: 1 }))]))));
    expect(r).toMatchObject({ status: "succeeded", output: { ok: 1 } });
  });

  it("short waits sleep in place; long waits return waiting with resumeAt and resume after", async () => {
    const { port } = api({});
    const slept: number[] = [];
    const short = T("T-SHORT", [wait(3, "short"), code("x", () => ({ ok: true }))]);
    expect(await runWorkflow("T-SHORT", { ...base(port, defs(short)), sleep: async (ms) => void slept.push(ms) })).toMatchObject({ status: "succeeded" });
    expect(slept).toEqual([3000]);

    const long = T("T-LONG", [code("before", () => ({ step: 1 })), branch("later", () => true, wait(3600, "an hour")), code("after", (c) => ({ step: 2, prev: c.last }))]);
    const first = await runWorkflow("T-LONG", base(port, defs(long)));
    expect(first).toMatchObject({ status: "waiting", resumeAt: "2026-12-17T07:30:00.000Z" });
    const r = await runWorkflow("T-LONG", { ...base(port, defs(long)), resume: { state: JSON.parse(JSON.stringify(first.state)) } });
    expect(r).toMatchObject({ status: "succeeded", output: { step: 2, prev: { step: 1 } } });
  });

  it("refuses resume state from another workflow or brand", async () => {
    const { port } = api(routes());
    const first = await runWorkflow("T-GATE", base(port, defs(flow)));
    const r = await runWorkflow("T-GATE", { ...base(port, defs(flow)), brandId: "00000000-0000-4000-8000-000000000002", resume: { state: first.state } });
    expect(r).toMatchObject({ status: "failed", error: { code: "engine.bad_state" } });
  });
});

describe("engine: MX prelude and run records", () => {
  const mx = (flow: Def["flow"]): Def => ({ ...T("MX-900", flow), trigger: { type: "manual", detail: "test" } });
  const preludeRoutes = (enabled: boolean) => ({
    "GET ": { status: 200, body: { id: BRAND, status: "active", timezone: "Asia/Kolkata" } },
    "GET /integrations": { status: 200, body: { items: [] } },
    "GET /workflows/MX-900/config": { status: 200, body: { enabled, config: { limit: 7 } } },
    "PATCH /workflow-runs/run-7": { status: 200, body: { id: "run-7" } },
    "POST /workflow-runs": { status: 201, body: { id: "run-new" } },
    "PATCH /workflow-runs/run-new": { status: 200, body: { id: "run-new" } },
  });

  it("marks the host's run running, merges brand config, and records the finish", async () => {
    const { port, calls } = api(preludeRoutes(true));
    const d = mx([code("use config", (c) => ({ limit: c.config.limit, tz: c.vars.brand.timezone, run: c.runId }))]);
    const r = await runWorkflow("MX-900", { ...base(port, defs(d)), runId: "run-7" });
    expect(r).toMatchObject({ status: "succeeded", output: { limit: 7, tz: "Asia/Kolkata", run: "run-7" } });
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches.map((p) => (p.body as { status: string }).status)).toEqual(["running", "succeeded"]);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/workflow-runs"))).toBe(false);
  });

  it("creates the run when the host did not pass one", async () => {
    const { port, calls } = api(preludeRoutes(true));
    const r = await runWorkflow("MX-900", base(port, defs(mx([code("x", () => ({ ok: true }))]))));
    expect(r).toMatchObject({ status: "succeeded", runId: "run-new" });
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/workflow-runs"))).toBe(true);
  });

  it("blocks a workflow that is disabled for the brand and closes the run", async () => {
    const { port, calls } = api(preludeRoutes(false));
    const r = await runWorkflow("MX-900", { ...base(port, defs(mx([code("x", () => ({ ran: true }))]))), runId: "run-7" });
    expect(r).toMatchObject({ status: "blocked", error: { code: "workflow.disabled" } });
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { status: "blocked" } });
  });

  it("after a failure runs the SW-004 error handler", async () => {
    const { port } = api({ ...preludeRoutes(true), "GET /healthz": { status: 500, body: {} }, "POST /escalations": { status: 201, body: { id: "e-1" } } });
    const r = await runWorkflow("MX-900", { ...base(port, defs(mx([call("health", "probe")]))), runId: "run-7" });
    expect(r.status).toBe("failed");
    expect(r.errorReport).toMatchObject({ retryable: true });
  });
});

describe("schedule and events", () => {
  it("matches cron fields, steps, ranges and lists", () => {
    expect(cronMatches("*/5 * * * *", new Date("2026-12-17T06:10:00Z"), "UTC")).toBe(true);
    expect(cronMatches("*/5 * * * *", new Date("2026-12-17T06:11:00Z"), "UTC")).toBe(false);
    expect(cronMatches("0 9,14,18 * * *", new Date("2026-12-17T14:00:30Z"), "UTC")).toBe(true);
    expect(cronMatches("30 9 * * 1-5", new Date("2026-12-19T09:30:00Z"), "UTC")).toBe(false); // Saturday
    expect(cronMatches("0 0 * * 7", new Date("2026-12-20T00:00:00Z"), "UTC")).toBe(true); // 7 = Sunday
  });

  it("reads the time in the brand's time zone", () => {
    const at = new Date("2026-12-14T03:30:00Z"); // Monday 09:00 in Asia/Kolkata
    expect(cronMatches("0 9 * * 1", at, "Asia/Kolkata")).toBe(true);
    expect(cronMatches("0 9 * * 1", at, "UTC")).toBe(false);
    expect(cronMatches("0 22 * * 0", new Date("2026-12-14T03:00:00Z"), "America/Los_Angeles")).toBe(false);
    expect(cronMatches("0 19 * * 0", new Date("2026-12-14T03:00:00Z"), "America/Los_Angeles")).toBe(true); // Sunday 19:00 PST
  });

  it("ORs day-of-month and day-of-week when both are restricted", () => {
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-14T09:00:00Z"), "UTC")).toBe(true); // Monday, not the 1st
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-01T09:00:00Z"), "UTC")).toBe(true); // the 1st, a Tuesday
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-02T09:00:00Z"), "UTC")).toBe(false);
  });

  it("rejects malformed expressions", () => {
    for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "*/0 * * * *", "a * * * *"]) expect(() => parseCron(bad), bad).toThrow();
  });

  it("lists due workflows and routes events to MX workflows", () => {
    const due = dueWorkflows([getDef("MX-001")!, getDef("MX-005")!], new Date("2026-12-17T01:15:00Z"), "UTC").map((d) => d.id);
    expect(due).toEqual(["MX-001", "MX-005"]);
    expect(workflowsForEvent("message.inbound")).toEqual(expect.arrayContaining(["MX-029", "MX-050"]));
    expect(workflowsForEvent("no.such.event")).toEqual([]);
    for (const e of EVENT_NAMES) if (!CUSTOM_ONLY_EVENTS.includes(e)) expect(workflowsForEvent(e).length, e).toBeGreaterThan(0);
    expect(triggerOf("MX-061")).toEqual({ type: "event", detail: "campaign.completed" });
    expect(triggerOf("MX-999")).toBeUndefined();
  });
});
