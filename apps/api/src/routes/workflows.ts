import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, principal, requireSuperadmin } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { notFound } from "../errors.ts";
import { BrandParams, Paging, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { queueCustomRun } from "../services/custom-workflows.ts";
import { createQueuedRun, withRefusalAudit, dependencyClosure, getConfig, getWorkflow, loadCatalogFile, onEnableApproved, startRun, syncCatalog, updateConfig } from "../services/workflows.ts";

const WfId = z.string().regex(/^(MX|SW)-\d{3}$/);
const CatalogQuery = z.object({ phase: z.coerce.number().int().min(1).max(17).optional(), category: z.string().optional(), kind: z.enum(["workflow", "subworkflow"]).optional() });
const WfParams = z.object({ id: WfId });
const BrandWfParams = z.object({ brandId: z.string().uuid(), id: WfId });
const RunParams = z.object({ brandId: z.string().uuid(), id: z.string().uuid() });
const Sync = z.object({ entries: z.array(z.unknown()).optional() }).default({});
const ConfigBody = z.object({
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  justification: z.string().max(2000).optional(),
});
const RunStatus = z.enum(["queued", "running", "succeeded", "failed", "blocked", "awaiting_approval", "waiting", "cancelled"]);
const NewRun = z.object({
  workflow_id: WfId,
  status: RunStatus.default("running"),
  trigger: z.string().max(200).optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.unknown().optional(),
  approval_id: z.string().uuid().optional(),
});
const RunPatch = z.object({ status: RunStatus, output: z.unknown().optional(), error: z.unknown().optional(), approval_id: z.string().uuid().optional() });
const ManualRun = z.object({ input: z.record(z.string(), z.unknown()).default({}) }).default({ input: {} });
const AnyWfId = z.string().regex(/^((MX|SW)-\d{3}|CW-\d{4})$/);
const RunQuery = Paging.extend({ workflow_id: AnyWfId.optional(), status: RunStatus.optional() });
const RunWfParams = z.object({ brandId: z.string().uuid(), id: AnyWfId });

registerExecutor("workflow.enable", (p, { tx, approval }) => onEnableApproved(tx, approval, p));

const CATALOG_COLUMNS = "id, name, kind, phase, category, version, definition_hash, depends_on, integrations, mcp_tools, requires_approval, build_status, updated_at";

export default async function workflowRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    // Global catalog: any signed-in caller may read it (no brand data in it).
    s.get("/v1/workflows", { schema: doc("workflows", "Workflow catalog", { query: CatalogQuery }) }, async (req) => {
      principal(req);
      const q = parse(CatalogQuery, req.query);
      return {
        items: await db.anonymous((tx) =>
          many(
            tx,
            `SELECT ${CATALOG_COLUMNS} FROM workflows
              WHERE ($1::int IS NULL OR phase = $1) AND ($2::text IS NULL OR category = $2) AND ($3::text IS NULL OR kind = $3)
              ORDER BY id`,
            [q.phase ?? null, q.category ?? null, q.kind ?? null],
          ),
        ),
      };
    });

    s.get("/v1/workflows/:id", { schema: doc("workflows", "Spec and dependency closure", { params: WfParams }) }, async (req) => {
      principal(req);
      const { id } = parse(WfParams, req.params);
      return db.anonymous(async (tx) => {
        const w = await getWorkflow(tx, id);
        return { ...w, dependencies: await dependencyClosure(tx, id) };
      });
    });

    s.post("/v1/admin/workflows/sync", { schema: doc("admin", "Load workflows/dist/catalog.json into the registry", { body: Sync }) }, async (req) => {
      const admin = requireSuperadmin(req);
      const body = parse(Sync, req.body ?? {});
      const raw = body.entries ?? (await loadCatalogFile());
      return db.platform((tx) => syncCatalog(tx, raw, admin.id));
    });

    // Per-brand view of the catalog (not in the contract table; used by the dashboard).
    s.get("/v1/brands/:brandId/workflows", { schema: doc("workflows", "Catalog with this brand's enablement", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "workflows.read");
      return {
        items: await db.brand(brandId, (tx) =>
          many(
            tx,
            `SELECT w.id, w.name, w.kind, w.phase, w.category, w.version, w.build_status, w.requires_approval, w.integrations,
                    coalesce(c.enabled, false) AS enabled, coalesce(c.config_version, 0) AS config_version
               FROM workflows w LEFT JOIN workflow_configs c ON c.workflow_id = w.id ORDER BY w.id`,
          ),
        ),
      };
    });

    s.get("/v1/brands/:brandId/workflows/:id/config", { schema: doc("workflows", "This brand's config", { params: BrandWfParams }) }, async (req) => {
      const { brandId, id } = parse(BrandWfParams, req.params);
      authorize(req, brandId, "workflows.read");
      return db.brand(brandId, async (tx) => {
        const cfg = await getConfig(tx, id);
        const w = await getWorkflow(tx, id);
        const integrations = await many<{ provider: string; activation_state: string; status: string }>(
          tx,
          "SELECT provider, activation_state, status FROM integrations WHERE provider = ANY($1)",
          [w.integrations],
        );
        return { ...cfg, config_schema: w.spec.config_schema ?? {}, integrations };
      });
    });

    s.put("/v1/brands/:brandId/workflows/:id/config", { schema: doc("workflows", "Save config (versioned); enabling needs approval", { params: BrandWfParams, body: ConfigBody }) }, async (req, reply) => {
      const { brandId, id } = parse(BrandWfParams, req.params);
      const body = parse(ConfigBody, req.body);
      const p = authorize(req, brandId, "workflows.manage");
      const actor = actorOf(p);
      const out = await db.brand(brandId, (tx) =>
        updateConfig(tx, deps, brandId, id, body, {
          by: `${actor.kind}:${actor.id}`,
          isSuperadmin: p.kind === "user" && p.isSuperadmin,
          requestedBy: p,
          actorKind: actor.kind,
        }),
      );
      return reply.status(out.approval_required ? 202 : 200).send(out);
    });

    s.get("/v1/brands/:brandId/workflows/:id/config/history", { schema: doc("workflows", "Config versions", { params: BrandWfParams }) }, async (req) => {
      const { brandId, id } = parse(BrandWfParams, req.params);
      authorize(req, brandId, "workflows.read");
      return {
        items: await db.brand(brandId, (tx) =>
          many(tx, "SELECT config_version, config, enabled, changed_by, changed_at FROM workflow_config_history WHERE workflow_id = $1 ORDER BY config_version DESC, id DESC", [id]),
        ),
      };
    });

    // Runs reported by the workflow engine or external automation -------------------------------------------------------------------
    s.post("/v1/brands/:brandId/workflow-runs", { schema: doc("workflows", "Report a run (refused if the workflow is not enabled)", { params: BrandParams, body: NewRun }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewRun, req.body);
      const p = authorize(req, brandId, "workflows.run");
      const actor = actorOf(p);
      const row = await withRefusalAudit(deps, brandId, body.workflow_id, actor, () =>
        db.brand(brandId, async (tx) => {
          if (body.approval_id && !(await one(tx, "SELECT 1 FROM approval_requests WHERE id = $1 AND brand_id = $2", [body.approval_id, brandId]))) throw notFound("Approval request");
          return startRun(tx, brandId, body, actor);
        }),
      );
      return reply.status(201).send(row);
    });

    // Manual start for the built-in engine: queued here, executed by the worker.
    s.post("/v1/brands/:brandId/workflows/:id/run", { schema: doc("workflows", "Start a run now (catalog or custom workflow; must be enabled)", { params: RunWfParams, body: ManualRun }) }, async (req, reply) => {
      const { brandId, id } = parse(RunWfParams, req.params);
      const body = parse(ManualRun, req.body ?? {});
      const p = authorize(req, brandId, "workflows.run");
      const actor = actorOf(p);
      const out = await withRefusalAudit(deps, brandId, id, actor, () =>
        db.brand(brandId, (tx) =>
          id.startsWith("CW-") ? queueCustomRun(tx, brandId, id, body.input, "manual", `${actor.kind}:${actor.id}`) : createQueuedRun(tx, brandId, id, body.input, actor),
        ),
      );
      // Enqueue after commit so the worker always finds the row.
      await deps.queue.enqueue("workflows", "run", { runId: out.run_id, brandId, workflowId: id }, { jobId: `run-${out.run_id}` });
      return reply.status(202).send(out);
    });

    s.patch("/v1/brands/:brandId/workflow-runs/:id", { schema: doc("workflows", "Finish or update a run", { params: RunParams, body: RunPatch }) }, async (req) => {
      const { brandId, id } = parse(RunParams, req.params);
      const body = parse(RunPatch, req.body);
      const p = authorize(req, brandId, "workflows.run");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        if (body.approval_id && !(await one(tx, "SELECT 1 FROM approval_requests WHERE id = $1 AND brand_id = $2", [body.approval_id, brandId]))) throw notFound("Approval request");
        const terminal = ["succeeded", "failed", "blocked", "cancelled"].includes(body.status);
        const row = await one(
          tx,
          `UPDATE workflow_runs SET status = $2, output = coalesce($3, output), error = coalesce($4, error),
              approval_id = coalesce($5, approval_id), finished_at = CASE WHEN $6::boolean THEN coalesce(finished_at, now()) ELSE NULL END
            WHERE id = $1 RETURNING *`,
          [id, body.status, body.output === undefined ? null : JSON.stringify(body.output), body.error === undefined ? null : JSON.stringify(body.error), body.approval_id ?? null, terminal],
        );
        if (!row) throw notFound("Workflow run");
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "workflow.run_updated", targetType: "workflow_run", targetId: id, metadata: { status: body.status } });
        return row;
      });
    });

    s.get("/v1/brands/:brandId/workflow-runs", { schema: doc("workflows", "Run history", { params: BrandParams, query: RunQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(RunQuery, req.query);
      authorize(req, brandId, "workflows.read");
      return {
        items: await db.brand(brandId, (tx) =>
          many(
            tx,
            `SELECT * FROM workflow_runs WHERE ($1::text IS NULL OR workflow_id = $1) AND ($2::text IS NULL OR status = $2)
              ORDER BY started_at DESC LIMIT $3 OFFSET $4`,
            [q.workflow_id ?? null, q.status ?? null, q.limit, q.offset],
          ),
        ),
      };
    });
  });
}
