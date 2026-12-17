import { API } from "../catalog/api.ts";
import { type CallItem, type Ctx, type Def, ERROR_HANDLER, expandFlow, type FlowItem, PRELUDE, type SubItem } from "../catalog/dsl.ts";
import { getDef as catalogDef } from "../catalog/index.ts";
import { StopWorkflow } from "../catalog/lib.ts";
import type { ApiPort, ApprovalDecision, FrameState, HttpMethod, RunOptions, RunResult, RunState } from "./types.ts";

export { StopWorkflow };

/**
 * The built-in Mikxx workflow engine.
 *
 * - call: 2xx sets last. 202 {approval_required} sets last and marks a pending approval for the next gate.
 *   422 policy.* and "workflow disabled" answers end the run as blocked. 5xx/network errors are retried
 *   twice, then the run fails. Other 4xx fail the run.
 * - gate: with a pending approval the run returns awaiting_approval and a JSON state; resuming with an
 *   approved/executed decision continues, rejected/expired/cancelled/failed ends it as blocked.
 * - wait: up to 5 s sleeps in place; longer returns waiting with resumeAt and state.
 * - sub: runs a sub-workflow with its own frame; its output becomes last.
 * - StopWorkflow (thrown by a step function) ends the run as succeeded or blocked.
 * - On failure the run is PATCHed to failed (when its id is known) and SW-004 runs.
 */

const MAX_INLINE_WAIT_SECONDS = 5;
const RETRIES = 2;

type Mark = Pick<FrameState, "resumeKind" | "inThen" | "approvalId">;
type Outcome =
  | { k: "ok"; value?: unknown; keep?: boolean }
  | { k: "stop"; status: "succeeded" | "blocked"; code: string; output?: unknown }
  | { k: "fail"; code: string; message: string; httpStatus?: number }
  | { k: "suspend"; status: "awaiting_approval" | "waiting"; approvalId?: string; resumeAt?: string; mark?: Mark; frames: FrameState[] };
type Approval = { id?: string; status: string; result?: unknown };
type Resume = { kind: NonNullable<FrameState["resumeKind"]>; inner: FrameState[]; approval?: Approval };

const ID_FIELDS: Record<string, string[]> = {
  approvals: ["approval_id"],
  contacts: ["contactId", "contact_id"],
  conversations: ["conversation_id"],
  messages: ["message_id"],
  escalations: ["escalation_id"],
  documents: ["document_id"],
  templates: ["template_id"],
  campaigns: ["campaign_id", "ad_campaign_id"],
  posts: ["post_id"],
  leads: ["lead_id"],
  workflows: ["workflow_id"],
};

const isObj = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const errorOf = (body: any): { code: string; message: string } => ({
  code: String(body?.error?.code ?? body?.code ?? ""),
  message: String(body?.error?.message ?? body?.message ?? ""),
});

class Run {
  runId?: string;
  constructor(
    readonly workflowId: string,
    readonly brandId: string,
    readonly api: ApiPort,
    readonly now: () => Date,
    readonly sleep: (ms: number) => Promise<void>,
    readonly defs: (id: string) => Def | undefined,
  ) {}

  ctx(frame: FrameState): Ctx {
    return {
      brandId: this.brandId,
      workflowId: this.workflowId,
      runId: this.runId,
      input: frame.input,
      config: frame.config,
      vars: frame.vars,
      last: frame.last,
      results: frame.results,
      now: this.now,
    };
  }

  /** A frame for a definition. Sub-workflows inherit the caller's config and resolved brand context. */
  newFrame(def: Def, input: Record<string, any>, parentConfig: Record<string, any>, parentVars: Record<string, any> = {}): FrameState {
    const vars: Record<string, any> = {};
    if (parentVars.brand !== undefined) vars.brand = clone(parentVars.brand);
    if (parentVars.integrations !== undefined) vars.integrations = clone(parentVars.integrations);
    return { id: def.id, pc: 0, input, config: { ...clone(def.config ?? {}), ...parentConfig }, vars, last: input, results: {} };
  }

  // Frames ------------------------------------------------------------------------------------
  async execFrame(frame: FrameState, inner: FrameState[], approval?: Resume["approval"]): Promise<Outcome> {
    const def = this.defs(frame.id);
    if (!def) return { k: "fail", code: "workflow.unknown", message: `unknown workflow ${frame.id}` };
    const flow = expandFlow(def);
    const offset = def.id.startsWith("MX-") ? PRELUDE.length : 0;
    let resume: Resume | null = frame.resumeKind ? { kind: frame.resumeKind, inner, approval } : null;
    frame.resumeKind = undefined;

    while (frame.pc < flow.length) {
      const item = flow[frame.pc]!;
      const out = await this.execItem(frame, item, resume);
      resume = null;
      if (out.k === "ok") {
        if (!out.keep) frame.last = out.value;
        const user = frame.pc - offset;
        if (user >= 0 && user < def.flow.length) frame.results[String(user)] = frame.last;
        frame.inThen = undefined;
        frame.approvalId = undefined;
        frame.pc++;
        continue;
      }
      if (out.k === "suspend") {
        const snap = clone({ ...frame, ...out.mark });
        return { ...out, mark: undefined, frames: [snap, ...out.frames] };
      }
      return out;
    }
    return { k: "ok", value: frame.last };
  }

  // Steps -------------------------------------------------------------------------------------
  async execItem(frame: FrameState, item: FlowItem, resume: Resume | null): Promise<Outcome> {
    try {
      if (resume?.kind === "wait") return { k: "ok", keep: true };
      if (resume?.kind === "gate") return await this.decide(frame.approvalId, resume.approval);
      switch (item.t) {
        case "call":
          return await this.execCall(frame, item);
        case "code": {
          const value = await item.fn(this.ctx(frame));
          return value === undefined ? { k: "ok", keep: true } : { k: "ok", value };
        }
        case "sub":
          return await this.execSub(frame, item, resume?.kind === "child" ? resume : null);
        case "wait": {
          const secs = Math.max(0, Math.ceil(item.secondsFn ? Number(await item.secondsFn(this.ctx(frame))) || 0 : item.seconds));
          if (secs === 0) return { k: "ok", keep: true };
          if (secs <= MAX_INLINE_WAIT_SECONDS) {
            await this.sleep(secs * 1000);
            return { k: "ok", keep: true };
          }
          return { k: "suspend", status: "waiting", resumeAt: new Date(this.now().getTime() + secs * 1000).toISOString(), mark: { resumeKind: "wait" }, frames: [] };
        }
        case "gate": {
          const id = item.approvalId ? await item.approvalId(this.ctx(frame)) : frame.pending;
          frame.pending = undefined;
          if (!id) return { k: "ok", keep: true };
          return { k: "suspend", status: "awaiting_approval", approvalId: id, mark: { resumeKind: "gate", approvalId: id }, frames: [] };
        }
        case "branch": {
          if (resume?.kind !== "child" && !(await item.when(this.ctx(frame)))) return { k: "ok", keep: true };
          const out = await this.execItem(frame, item.then, resume);
          return out.k === "suspend" ? { ...out, mark: { ...out.mark, inThen: true } } : out;
        }
        case "each": {
          const items = await item.items(this.ctx(frame));
          const results: unknown[] = [];
          for (const [i, el] of (Array.isArray(items) ? items : []).entries()) {
            frame.vars.item = el;
            const out = await this.execItem(frame, item.do, null);
            if (out.k === "ok") results.push(out.value);
            else if (out.k === "stop") results.push(out.status === "blocked" ? { blocked: out.code } : { stopped: out.code });
            else if (out.k === "fail") return out;
            else return { k: "fail", code: "engine.suspend_in_each", message: "a step inside each() cannot wait or await approval" };
            if (item.pauseMs && i < items.length - 1) await this.sleep(Math.min(item.pauseMs, MAX_INLINE_WAIT_SECONDS * 1000));
          }
          delete frame.vars.item;
          return { k: "ok", value: results };
        }
      }
    } catch (e) {
      if (e instanceof StopWorkflow) return { k: "stop", status: e.status, code: e.reason, output: e.output };
      const err = e as Error;
      return { k: "fail", code: "step.error", message: `${err?.name ?? "Error"}: ${err?.message ?? String(e)}` };
    }
  }

  private defaultId(path: string, frame: FrameState): string | undefined {
    const segs = path.split("/");
    const resource = segs[segs.indexOf("{id}") - 1] ?? "";
    if (resource === "workflow-runs") return this.runId;
    const fields = resource === "campaigns" && segs.includes("ads") ? ["ad_campaign_id"] : (ID_FIELDS[resource] ?? []);
    for (const src of [frame.last, frame.input]) {
      if (!isObj(src)) continue;
      for (const f of fields) if (typeof src[f] === "string" && src[f]) return src[f];
    }
    for (const src of [frame.last, frame.input]) if (isObj(src) && typeof src.id === "string" && src.id) return src.id;
    if (resource === "workflows") return this.workflowId;
    return undefined;
  }

  async request(method: HttpMethod, path: string, query?: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> {
    let res: { status: number; body: any } = { status: 0, body: null };
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      try {
        res = await this.api.request(method, path, { query, body });
      } catch (e) {
        res = { status: 0, body: { error: { code: "network", message: (e as Error)?.message ?? String(e) } } };
      }
      if ((res.status >= 500 || res.status === 0) && attempt < RETRIES) {
        await this.sleep(250 * 2 ** attempt);
        continue;
      }
      break;
    }
    return res;
  }

  private async execCall(frame: FrameState, item: CallItem): Promise<Outcome> {
    const ep = API[item.api];
    const a = item.args ? (await item.args(this.ctx(frame))) ?? {} : {};
    let path = ep.path.replace("{brandId}", encodeURIComponent(this.brandId));
    if (path.includes("{id}")) {
      const id = a.params?.id ?? this.defaultId(ep.path, frame);
      if (!id) return { k: "fail", code: "engine.missing_path_id", message: `${item.api}: no value for {id} in ${ep.path}` };
      path = path.replace("{id}", encodeURIComponent(String(id)));
    }
    const query = a.query
      ? Object.fromEntries(Object.entries(a.query).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]))
      : undefined;
    const body = ep.method === "POST" || ep.method === "PUT" || ep.method === "PATCH" ? (a.body !== undefined ? a.body : (frame.last ?? {})) : undefined;
    const res = await this.request(ep.method, path, query && Object.keys(query).length ? query : undefined, body);
    const err = errorOf(res.body);
    if (res.status >= 200 && res.status < 300) {
      if (res.status === 202 && res.body?.approval_required === true && res.body?.approval_id) frame.pending = String(res.body.approval_id);
      frame.results[item.api] = res.body;
      return { k: "ok", value: res.body };
    }
    if (res.status === 422 && err.code.startsWith("policy.")) return { k: "stop", status: "blocked", code: err.code, output: { reason: err.code, message: err.message } };
    if ((res.status === 409 || res.status === 404 || res.status === 403) && /disabled/i.test(`${err.code} ${err.message}`)) {
      return { k: "stop", status: "blocked", code: "workflow.disabled", output: { reason: err.code || "workflow.disabled", message: err.message } };
    }
    return { k: "fail", code: err.code || `http.${res.status || "network"}`, message: `${ep.method} ${ep.path} answered ${res.status}${err.message ? `: ${err.message}` : ""}`, httpStatus: res.status };
  }

  private async execSub(frame: FrameState, item: SubItem, resume: Resume | null): Promise<Outcome> {
    const def = this.defs(item.id);
    if (!def) return { k: "fail", code: "workflow.unknown", message: `unknown sub-workflow ${item.id}` };
    let child: FrameState;
    let inner: FrameState[] = [];
    if (resume) {
      const [first, ...rest] = resume.inner;
      if (!first || first.id !== item.id) return { k: "fail", code: "engine.bad_state", message: `resume state does not match ${item.id}` };
      child = first;
      inner = rest;
    } else {
      const args = item.args ? await item.args(this.ctx(frame)) : isObj(frame.last) ? frame.last : { value: frame.last };
      child = this.newFrame(def, isObj(args) ? clone(args) : {}, frame.config, frame.vars);
    }
    const out = await this.execFrame(child, inner, resume?.approval);
    if (out.k === "suspend") return { ...out, mark: { resumeKind: "child" } };
    if (out.k !== "ok") return out;
    const v: any = out.value;
    frame.results[item.id] = v;
    switch (item.role) {
      case "context":
        frame.vars.brand = isObj(v) ? v.brand : undefined;
        frame.vars.integrations = isObj(v) ? v.integrations : undefined;
        return { k: "ok", keep: true };
      case "config":
        frame.config = { ...frame.config, ...(isObj(v) && isObj(v.config) ? v.config : {}) };
        return { k: "ok", keep: true };
      case "runStart":
        this.runId = this.runId ?? (isObj(v) && typeof v.run_id === "string" ? v.run_id : undefined);
        return { k: "ok", keep: true };
      case "runFinish":
        return { k: "ok", keep: true };
      default:
        return { k: "ok", value: v };
    }
  }

  private async decide(approvalId: string | undefined, given: Resume["approval"]): Promise<Outcome> {
    if (!approvalId) return { k: "ok", keep: true };
    let status: string;
    let result: unknown;
    if (given && (!given.id || given.id === approvalId)) {
      status = given.status;
      result = given.result;
    } else {
      const path = API.approvalGet.path.replace("{brandId}", encodeURIComponent(this.brandId)).replace("{id}", encodeURIComponent(approvalId));
      const res = await this.request("GET", path);
      if (res.status < 200 || res.status >= 300) return { k: "fail", code: errorOf(res.body).code || `http.${res.status}`, message: `could not read approval ${approvalId}` };
      status = String(res.body?.status ?? "pending");
      result = res.body?.result ?? res.body;
    }
    if (status === "approved" || status === "executed") return { k: "ok", value: isObj(result) ? result : { approval_id: approvalId, status } };
    if (status === "pending") return { k: "suspend", status: "awaiting_approval", approvalId, mark: { resumeKind: "gate", approvalId }, frames: [] };
    return { k: "stop", status: "blocked", code: `approval.${status}`, output: { approval_id: approvalId, status } };
  }
}

function isRunState(v: unknown): v is RunState {
  return isObj(v) && v.v === 1 && Array.isArray(v.frames) && v.frames.length > 0;
}

export interface RunWorkflowOptions extends Omit<RunOptions, "resume"> {
  resume?: { state: unknown; approval?: { id: string; status: ApprovalDecision; result?: unknown } };
  /** Look up definitions somewhere other than the catalog (tests). */
  defs?: (id: string) => Def | undefined;
}

/** Run (or resume) one workflow for one brand. Never throws for workflow problems; see RunResult. */
export async function runWorkflow(id: string, opts: RunWorkflowOptions): Promise<RunResult> {
  const defs = opts.defs ?? catalogDef;
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const run = new Run(id, opts.brandId, opts.api, now, sleep, defs);
  run.runId = opts.runId;

  let root: FrameState;
  let inner: FrameState[] = [];
  if (opts.resume) {
    const state = opts.resume.state;
    if (!isRunState(state) || state.workflowId !== id || state.brandId !== opts.brandId) {
      return { status: "failed", error: { code: "engine.bad_state", message: "resume state does not belong to this workflow and brand" }, runId: run.runId };
    }
    const frames = clone(state.frames);
    root = frames[0]!;
    inner = frames.slice(1);
    run.runId = opts.runId ?? state.runId;
  } else {
    const def = defs(id);
    if (!def) return { status: "failed", error: { code: "workflow.unknown", message: `unknown workflow ${id}` }, runId: run.runId };
    const input = isObj(opts.input) ? clone(opts.input) : {};
    // Required inputs (declared with a trailing "!") must be present before any step runs.
    const missing = Object.entries(def.inputs ?? {})
      .filter(([k, t]) => t.endsWith("!") && (input[k] === undefined || input[k] === null || input[k] === ""))
      .map(([k]) => k);
    if (missing.length) {
      const error = { code: "input.invalid", message: `missing required input: ${missing.join(", ")}` };
      if (run.runId) {
        const path = API.runPatch.path.replace("{brandId}", encodeURIComponent(opts.brandId)).replace("{id}", encodeURIComponent(run.runId));
        await opts.api.request("PATCH", path, { body: { status: "failed", output: { missing }, error } }).catch(() => undefined);
      }
      return { status: "failed", error, output: { missing }, runId: run.runId };
    }
    root = run.newFrame(def, input, {});
    root.vars.trigger = opts.trigger;
  }

  const out = await run.execFrame(root, inner, opts.resume?.approval);
  const finish = async (status: string, output: unknown, error?: { code: string; message: string }) => {
    if (!run.runId) return;
    const path = API.runPatch.path.replace("{brandId}", encodeURIComponent(opts.brandId)).replace("{id}", encodeURIComponent(run.runId));
    try {
      await opts.api.request("PATCH", path, { body: { status, output: isObj(output) ? output : { value: output ?? null }, error } });
    } catch {
      /* the host also records the final status */
    }
  };

  switch (out.k) {
    case "ok":
      return { status: "succeeded", output: out.value, runId: run.runId };
    case "stop": {
      const error = out.status === "blocked" ? { code: out.code, message: `blocked: ${out.code}` } : undefined;
      await finish(out.status, out.output ?? { reason: out.code }, error);
      return { status: out.status, output: out.output ?? { reason: out.code }, error, runId: run.runId };
    }
    case "suspend": {
      const state: RunState = { v: 1, workflowId: id, brandId: opts.brandId, runId: run.runId, trigger: opts.trigger, frames: out.frames };
      return { status: out.status, approvalId: out.approvalId, resumeAt: out.resumeAt, state, runId: run.runId };
    }
    case "fail": {
      const error = { code: out.code, message: out.message };
      await finish("failed", {}, error);
      let errorReport: unknown;
      const handler = defs(ERROR_HANDLER);
      if (handler && id !== ERROR_HANDLER && id.startsWith("MX-")) {
        const frame = run.newFrame(handler, { workflow_id: id, run_id: run.runId, error: { ...error, http_status: out.httpStatus ?? null } }, {});
        const report = await run.execFrame(frame, []);
        if (report.k === "ok") errorReport = report.value;
      }
      return { status: "failed", error, runId: run.runId, errorReport };
    }
  }
}

