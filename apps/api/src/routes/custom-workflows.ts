import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { many, one } from "../db.ts";
import { notFound, policyDenied } from "../errors.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { createQueuedRun, getWorkflow } from "../services/workflows.ts";
import {
  CustomPatch,
  CwId,
  customDetail,
  duplicateCustom,
  EFFECTIVE_STATUS,
  createCustom,
  NewCustom,
  onCustomEnableApproved,
  queueCustomRun,
  requestEnable,
  requestStepApproval,
  setDisabled,
  updateCustom,
  versions,
} from "../services/custom-workflows.ts";
import { DefinitionSchema, CUSTOM_API_KEYS, describeCustom, integrationsOf } from "../../../../workflows/engine/custom.ts";
import { API } from "../../../../workflows/catalog/api.ts";
import { EVENT_NAMES } from "../../../../workflows/catalog/dsl.ts";

registerExecutor("custom_workflow.enable", (p, { tx, approval }) => onCustomEnableApproved(tx, approval, p));

const CwParams = z.object({ brandId: z.string().uuid(), id: CwId });
const VersionParams = CwParams.extend({ version: z.coerce.number().int().min(1) });
const RunParams = z.object({ brandId: z.string().uuid(), id: z.string().uuid() });
const Justify = z.object({ justification: z.string().max(2000).optional() }).default({});
const Dup = z.object({ name: z.string().trim().min(1).max(120).optional() }).default({});
const RunBody = z.object({ input: z.record(z.string(), z.unknown()).default({}) }).default({ input: {} });
const StepApproval = z.object({ step: z.number().int().min(1).max(50), title: z.string().min(1).max(200) });
const Validate = z.object({ definition: z.unknown() });

const UiStatus = z.enum(["draft", "disabled", "enabled", "pending_approval", "archived", "running", "succeeded", "failed"]);
const DashQuery = z.object({
  q: z.string().max(100).optional(),
  kind: z.enum(["workflow", "subworkflow", "custom"]).optional(),
  status: UiStatus.optional(),
  category: z.string().max(60).optional(),
  integration: z.string().max(40).optional(),
});

/** Run status → the activity bucket the dashboard shows. */
export const ACTIVITY = `CASE WHEN r.status IN ('queued','running','waiting','awaiting_approval') THEN 'running'
  WHEN r.status = 'succeeded' THEN 'succeeded' WHEN r.status IN ('failed','blocked') THEN 'failed' ELSE NULL END`;

interface DashItem {
  id: string;
  kind: string;
  name: string;
  category: string;
  version: string;
  status: string;
  activity: string | null;
  trigger: unknown;
  integrations: string[];
  requires_approval: boolean;
  last_run_at: string | null;
  last_run_status: string | null;
  last_duration_ms: number | null;
  runs_7d: number;
  failures_7d: number;
  created_via: string | null;
  created_by: string | null;
  updated_at: string | null;
}

export default async function customWorkflowRoutes(app: FastifyInstance): Promise<void> {
  // Open live streams; ended on shutdown so a deploy or restart is not held up by connected browsers.
  const streams = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const stop of [...streams]) stop();
  });

  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    // What a definition may contain (builder palette): API steps, events, sub-workflows.
    s.get("/v1/workflow-builder/palette", { schema: doc("workflows", "Building blocks for custom workflows") }, async () =>
      db.anonymous(async (tx) => ({
        apis: CUSTOM_API_KEYS.map((k) => ({ key: k, method: API[k].method, path: API[k].path })),
        events: EVENT_NAMES,
        subworkflows: await many(tx, "SELECT id, name FROM workflows WHERE kind = 'subworkflow' ORDER BY id"),
        step_types: ["call", "sub", "wait", "approval", "set", "stop"],
        condition_ops: ["eq", "ne", "gt", "gte", "lt", "lte", "exists", "not_exists", "in", "contains"],
      })),
    );

    s.post("/v1/workflow-builder/validate", { schema: doc("workflows", "Check a custom workflow definition without saving it", { body: Validate }) }, async (req) => {
      const { definition } = parse(Validate, req.body);
      const r = DefinitionSchema.safeParse(definition);
      if (!r.success) return { valid: false, errors: r.error.issues.slice(0, 30).map((i) => ({ path: i.path.join("."), message: i.message })) };
      return { valid: true, steps_text: describeCustom("CW-0000", "preview", r.data) };
    });

    // Unified dashboard list: catalog + custom, with status, last run and 7-day activity.
    s.get("/v1/brands/:brandId/workflow-dashboard", { schema: doc("workflows", "Every workflow with status and recent activity", { params: BrandParams, query: DashQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(DashQuery, req.query);
      authorize(req, brandId, "workflows.read");
      return db.brand(brandId, async (tx) => {
        const runs = `
          SELECT DISTINCT ON (workflow_id) workflow_id, status, started_at, finished_at,
                 (extract(epoch FROM (finished_at - started_at)) * 1000)::bigint AS duration_ms
            FROM workflow_runs ORDER BY workflow_id, started_at DESC`;
        const week = `
          SELECT workflow_id, count(*)::int AS runs_7d, count(*) FILTER (WHERE status IN ('failed','blocked'))::int AS failures_7d
            FROM workflow_runs WHERE started_at > now() - interval '7 days' GROUP BY workflow_id`;
        const catalog = await many<DashItem>(
          tx,
          `SELECT w.id, w.kind, w.name, w.category, w.version, w.integrations, w.requires_approval, w.spec->'trigger' AS trigger,
                  CASE WHEN coalesce(c.enabled, false) THEN 'enabled'
                       WHEN EXISTS (SELECT 1 FROM approval_requests a WHERE a.action = 'workflow.enable' AND a.status = 'pending' AND a.target_id = $1 || ':' || w.id)
                       THEN 'pending_approval' ELSE 'disabled' END AS status,
                  (SELECT ${ACTIVITY} FROM (SELECT lr.status) r) AS activity,
                  lr.started_at AS last_run_at, lr.status AS last_run_status, lr.duration_ms AS last_duration_ms,
                  coalesce(wk.runs_7d, 0) AS runs_7d, coalesce(wk.failures_7d, 0) AS failures_7d,
                  NULL AS created_via, NULL AS created_by, c.updated_at
             FROM workflows w LEFT JOIN workflow_configs c ON c.workflow_id = w.id
             LEFT JOIN (${runs}) lr ON lr.workflow_id = w.id LEFT JOIN (${week}) wk ON wk.workflow_id = w.id`,
          [brandId],
        );
        const custom = await many<DashItem>(
          tx,
          `SELECT cw.id, 'custom' AS kind, cw.name, cw.category, 'v' || cw.current_version AS version,
                  v.definition->'trigger' AS trigger, ARRAY[]::text[] AS integrations,
                  EXISTS (SELECT 1 FROM jsonb_array_elements(v.definition->'steps') st WHERE st->>'type' = 'approval') AS requires_approval,
                  ${EFFECTIVE_STATUS} AS status, (SELECT ${ACTIVITY} FROM (SELECT lr.status) r) AS activity,
                  lr.started_at AS last_run_at, lr.status AS last_run_status, lr.duration_ms AS last_duration_ms,
                  coalesce(wk.runs_7d, 0) AS runs_7d, coalesce(wk.failures_7d, 0) AS failures_7d,
                  cw.created_via, cw.created_by, cw.updated_at, v.definition
             FROM custom_workflows cw
             JOIN custom_workflow_versions v ON v.workflow_id = cw.id AND v.version = cw.current_version
             LEFT JOIN approval_requests ar ON ar.id = cw.pending_approval_id
             LEFT JOIN (${runs}) lr ON lr.workflow_id = cw.id LEFT JOIN (${week}) wk ON wk.workflow_id = cw.id`,
        );
        for (const c of custom as (DashItem & { definition?: unknown })[]) {
          c.integrations = integrationsOf(c.definition as never);
          delete c.definition;
        }
        let items = [...custom, ...catalog];
        const counts = {
          total: items.length,
          catalog: catalog.length,
          custom: custom.length,
          by_status: Object.fromEntries(["draft", "disabled", "enabled", "pending_approval", "archived"].map((st) => [st, items.filter((i) => i.status === st).length])),
          by_activity: Object.fromEntries(["running", "succeeded", "failed"].map((st) => [st, items.filter((i) => i.activity === st).length])),
        };
        if (q.kind) items = items.filter((i) => i.kind === q.kind);
        if (q.status) items = items.filter((i) => i.status === q.status || i.activity === q.status);
        if (q.category) items = items.filter((i) => i.category === q.category);
        if (q.integration) items = items.filter((i) => i.integrations.includes(q.integration!));
        if (q.q) {
          const needle = q.q.toLowerCase();
          items = items.filter((i) => i.id.toLowerCase().includes(needle) || i.name.toLowerCase().includes(needle) || i.category.toLowerCase().includes(needle));
        }
        if (!q.status || q.status !== "archived") items = items.filter((i) => i.status !== "archived" || q.status === "archived");
        return { counts, items };
      });
    });

    // Custom workflows ------------------------------------------------------------------------
    s.post("/v1/brands/:brandId/custom-workflows", { schema: doc("workflows", "Create a custom workflow (draft, version 1)", { params: BrandParams, body: NewCustom }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewCustom, req.body);
      const p = authorize(req, brandId, "workflows.manage");
      return reply.status(201).send(await db.brand(brandId, (tx) => createCustom(tx, brandId, body, p)));
    });

    s.get("/v1/brands/:brandId/custom-workflows/:id", { schema: doc("workflows", "Custom workflow with its versions", { params: CwParams }) }, async (req) => {
      const { brandId, id } = parse(CwParams, req.params);
      authorize(req, brandId, "workflows.read");
      return db.brand(brandId, (tx) => customDetail(tx, id));
    });

    s.get("/v1/brands/:brandId/custom-workflows/:id/versions/:version", { schema: doc("workflows", "One version's definition", { params: VersionParams }) }, async (req) => {
      const { brandId, id, version } = parse(VersionParams, req.params);
      authorize(req, brandId, "workflows.read");
      return db.brand(brandId, async (tx) => {
        const v = (await versions(tx, id)).find((x) => x.version === version);
        if (!v) throw notFound("Workflow version");
        return v;
      });
    });

    s.patch("/v1/brands/:brandId/custom-workflows/:id", { schema: doc("workflows", "Edit (a changed definition or name adds a version)", { params: CwParams, body: CustomPatch }) }, async (req) => {
      const { brandId, id } = parse(CwParams, req.params);
      const body = parse(CustomPatch, req.body);
      const p = authorize(req, brandId, "workflows.manage");
      return db.brand(brandId, (tx) => updateCustom(tx, brandId, id, body, p));
    });

    s.post("/v1/brands/:brandId/custom-workflows/:id/duplicate", { schema: doc("workflows", "Copy into a new draft", { params: CwParams, body: Dup }) }, async (req, reply) => {
      const { brandId, id } = parse(CwParams, req.params);
      const body = parse(Dup, req.body ?? {});
      const p = authorize(req, brandId, "workflows.manage");
      return reply.status(201).send(await db.brand(brandId, (tx) => duplicateCustom(tx, brandId, id, p, body.name)));
    });

    s.post("/v1/brands/:brandId/custom-workflows/:id/enable", { schema: doc("workflows", "Enable the current version (approval unless a superadmin in the dashboard)", { params: CwParams, body: Justify }) }, async (req, reply) => {
      const { brandId, id } = parse(CwParams, req.params);
      const body = parse(Justify, req.body ?? {});
      const p = authorize(req, brandId, "workflows.manage");
      const out = await db.brand(brandId, (tx) => requestEnable(tx, deps, brandId, id, p, body.justification));
      return reply.status(out.approval_required ? 202 : 200).send(out);
    });

    s.post("/v1/brands/:brandId/custom-workflows/:id/disable", { schema: doc("workflows", "Disable (runs stop being started)", { params: CwParams }) }, async (req) => {
      const { brandId, id } = parse(CwParams, req.params);
      const p = authorize(req, brandId, "workflows.manage");
      return db.brand(brandId, (tx) => setDisabled(tx, brandId, id, p));
    });

    s.post("/v1/brands/:brandId/custom-workflows/:id/archive", { schema: doc("workflows", "Archive (kept with its history; never deleted)", { params: CwParams }) }, async (req) => {
      const { brandId, id } = parse(CwParams, req.params);
      const p = authorize(req, brandId, "workflows.manage");
      return db.brand(brandId, (tx) => setDisabled(tx, brandId, id, p, true));
    });

    // Runs -------------------------------------------------------------------------------------
    s.post("/v1/brands/:brandId/custom-workflows/:id/run", { schema: doc("workflows", "Start the enabled version now", { params: CwParams, body: RunBody }) }, async (req, reply) => {
      const { brandId, id } = parse(CwParams, req.params);
      const body = parse(RunBody, req.body ?? {});
      const p = authorize(req, brandId, "workflows.run");
      const a = actorOf(p);
      const out = await db.brand(brandId, (tx) => queueCustomRun(tx, brandId, id, body.input, "manual", `${a.kind}:${a.id}`));
      await deps.queue.enqueue("workflows", "run", { runId: out.run_id, brandId, workflowId: id }, { jobId: `run-${out.run_id}` });
      return reply.status(202).send(out);
    });

    s.get("/v1/brands/:brandId/workflow-runs/:id", { schema: doc("workflows", "One run with its activity history", { params: RunParams }) }, async (req) => {
      const { brandId, id } = parse(RunParams, req.params);
      authorize(req, brandId, "workflows.read");
      return db.brand(brandId, async (tx) => {
        const run = await one<Record<string, unknown> & { workflow_id: string; approval_id: string | null }>(
          tx,
          `SELECT r.*, (extract(epoch FROM (coalesce(r.finished_at, now()) - r.started_at)) * 1000)::bigint AS duration_ms FROM workflow_runs r WHERE r.id = $1`,
          [id],
        );
        if (!run) throw notFound("Workflow run");
        const activity = await many(
          tx,
          `SELECT id, created_at, actor_kind, actor_id, action, metadata FROM audit_log
            WHERE (target_type = 'workflow_run' AND target_id = $1) OR (target_type = 'approval_request' AND target_id = $2::text)
            ORDER BY created_at, id LIMIT 200`,
          [id, run.approval_id ?? "-"],
        );
        const approval = run.approval_id ? await one(tx, "SELECT id, action, title, status, created_at, decided_at FROM approval_requests WHERE id = $1", [run.approval_id]) : null;
        const { state: _state, ...rest } = run as Record<string, unknown>;
        return { ...rest, approval, activity };
      });
    });

    s.post("/v1/brands/:brandId/workflow-runs/:id/retry", { schema: doc("workflows", "Run again with the same input (failed or blocked runs)", { params: RunParams }) }, async (req, reply) => {
      const { brandId, id } = parse(RunParams, req.params);
      const p = authorize(req, brandId, "workflows.run");
      const a = actorOf(p);
      const out = await db.brand(brandId, async (tx) => {
        const run = await one<{ workflow_id: string; status: string; input: Record<string, unknown> | null }>(tx, "SELECT workflow_id, status, input FROM workflow_runs WHERE id = $1", [id]);
        if (!run) throw notFound("Workflow run");
        if (!["failed", "blocked", "cancelled"].includes(run.status)) {
          throw policyDenied("run_not_retryable", "Only failed, blocked or cancelled runs can be retried");
        }
        const input = { ...(run.input ?? {}), retry_of: id };
        if (run.workflow_id.startsWith("CW-")) return { ...(await queueCustomRun(tx, brandId, run.workflow_id, input, "retry", `${a.kind}:${a.id}`)), workflow_id: run.workflow_id };
        await getWorkflow(tx, run.workflow_id);
        return { ...(await createQueuedRun(tx, brandId, run.workflow_id, input, a)), workflow_id: run.workflow_id };
      });
      await deps.queue.enqueue("workflows", "run", { runId: out.run_id, brandId, workflowId: out.workflow_id }, { jobId: `run-${out.run_id}` });
      return reply.status(202).send(out);
    });

    s.post("/v1/brands/:brandId/workflow-runs/:id/approval-request", { schema: doc("workflows", "Engine only: a custom workflow's approval step", { params: RunParams, body: StepApproval }) }, async (req, reply) => {
      const { brandId, id } = parse(RunParams, req.params);
      const body = parse(StepApproval, req.body);
      const p = authorize(req, brandId, "approvals.request");
      return reply.status(202).send(await db.brand(brandId, (tx) => requestStepApproval(tx, deps, brandId, id, p, body.step, body.title)));
    });

    // Real-time: server-sent events with live counters. PostgreSQL is the source; the stream
    // re-reads every 3 s and sends a snapshot only when something changed.
    s.get("/v1/brands/:brandId/live", { schema: doc("workflows", "Live counters (text/event-stream)", { params: BrandParams }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "workflows.read");
      const snapshot = () =>
        db.brand(brandId, (tx) =>
          one<Record<string, unknown>>(
            tx,
            `SELECT
               (SELECT count(*)::int FROM approval_requests WHERE status = 'pending') AS pending_approvals,
               (SELECT count(*)::int FROM workflow_runs WHERE status IN ('queued','running','waiting','awaiting_approval')) AS runs_active,
               (SELECT count(*)::int FROM workflow_runs WHERE status IN ('failed','blocked') AND started_at > now() - interval '24 hours') AS runs_failed_24h,
               (SELECT count(*)::int FROM workflow_runs WHERE status = 'succeeded' AND started_at > now() - interval '24 hours') AS runs_succeeded_24h,
               (SELECT count(*)::int FROM custom_workflows WHERE status <> 'archived') AS custom_workflows,
               (SELECT count(*)::int FROM workflow_configs WHERE enabled) + (SELECT count(*)::int FROM custom_workflows WHERE status = 'enabled') AS workflows_enabled,
               (SELECT count(*)::int FROM conversations WHERE status = 'pending_human') AS conversations_waiting,
               greatest((SELECT max(greatest(started_at, coalesce(finished_at, started_at))) FROM workflow_runs),
                        (SELECT max(updated_at) FROM custom_workflows),
                        (SELECT max(created_at) FROM approval_requests),
                        (SELECT max(updated_at) FROM workflow_configs)) AS changed_at`,
          ),
        );
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
      let last = "";
      let closed = false;
      const send = async () => {
        if (closed) return;
        try {
          const snap = await snapshot();
          const text = JSON.stringify(snap);
          if (text !== last) {
            last = text;
            res.write(`event: counters\ndata: ${text}\n\n`);
          } else res.write(": keep-alive\n\n");
        } catch {
          res.write(`event: error\ndata: {"message":"snapshot failed"}\n\n`);
        }
      };
      await send();
      const t = setInterval(send, 3000);
      // Close after 10 minutes; the browser reconnects (and re-authenticates).
      const end = setTimeout(() => res.end(), 10 * 60_000);
      const stop = () => {
        closed = true;
        clearInterval(t);
        clearTimeout(end);
        streams.delete(stop);
        if (!res.writableEnded) res.end();
      };
      streams.add(stop);
      req.raw.on("close", stop);
    });
  });
}
