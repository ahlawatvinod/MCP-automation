import type { FastifyInstance } from "fastify";
import { ALL_DEFS, cronMatches, getDef, runWorkflow, triggerOf, workflowsForEvent, type ApiPort, type RunResult } from "../../../../workflows/engine/index.ts";
import { definitionHash } from "../../../../workflows/generator/build.ts";
import { engineTokenPayload } from "../auth.ts";
import { audit, many, one, type Db } from "../db.ts";
import type { JobQueue } from "../deps.ts";
import { loadCustomDef, queueCustomRun, triggeredCustom } from "../services/custom-workflows.ts";

/**
 * Hosts the built-in workflow engine (replaces n8n). The engine itself is pure: it only
 * talks to the Mikxx API through an ApiPort. Here the port is Fastify's in-process inject,
 * authenticated as a short-lived, brand-bound engine principal, so every workflow step goes
 * through the same routes, RBAC, consent, window, template, budget and approval checks as
 * any other client. Nothing in the engine can reach Meta directly.
 *
 * Responsibilities:
 *  - execute a queued run (manual, cron, event) and persist its outcome;
 *  - resume runs that waited for an approval decision or a timer;
 *  - fire cron schedules per brand timezone, at most once per minute per workflow;
 *  - fan domain events out to the workflows that subscribe to them.
 * Workflows only run for brands that enabled them (workflow_configs.enabled = true).
 */
export interface EngineHostOptions {
  app: FastifyInstance;
  db: Db;
  queue: JobQueue;
  now?: () => Date;
  /** Injected for tests; production lets short waits sleep for real. */
  sleep?: (ms: number) => Promise<void>;
}

interface RunRow {
  id: string;
  brand_id: string;
  workflow_id: string;
  status: string;
  trigger: string | null;
  input: Record<string, unknown> | null;
  state: unknown;
  approval_id: string | null;
  attempts: number;
  workflow_version: number | null;
}

const isCustom = (id: string) => id.startsWith("CW-");

const FINAL = new Set(["succeeded", "failed", "blocked", "cancelled"]);

export class EngineHost {
  private now: () => Date;
  constructor(private o: EngineHostOptions) {
    this.now = o.now ?? (() => new Date());
  }

  /** ApiPort for one brand and run: in-process HTTP with an engine token. */
  apiFor(brandId: string, workflowId: string, runId?: string): ApiPort {
    const { app } = this.o;
    const token = app.jwt.sign(engineTokenPayload(brandId, workflowId, runId), { expiresIn: "5m" });
    return {
      async request(method, path, opts = {}) {
        const query = opts.query
          ? Object.fromEntries(Object.entries(opts.query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
          : undefined;
        const res = await app.inject({
          method,
          url: path,
          query,
          headers: { authorization: `Bearer ${token}`, "x-mikxx-internal": app.internalSecret, ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
          payload: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        let body: unknown = undefined;
        try {
          body = res.body ? JSON.parse(res.body) : undefined;
        } catch {
          body = res.body;
        }
        return { status: res.statusCode, body };
      },
    };
  }

  private hashes: Record<string, string> | null = null;
  /** Definition hashes of the catalog built into this engine (input of MX-004 drift check). */
  engineHashes(): Record<string, string> {
    this.hashes ??= Object.fromEntries(ALL_DEFS.map((d) => [d.id, definitionHash(d)]));
    return this.hashes;
  }

  /** Creates a queued run for an enabled workflow and enqueues it. Returns null when disabled. */
  async startRun(brandId: string, workflowId: string, trigger: string, input: Record<string, unknown> = {}, triggerEvent?: string): Promise<string | null> {
    if (isCustom(workflowId)) {
      const id = await this.o.db.brand(brandId, async (tx) => {
        try {
          return (await queueCustomRun(tx, brandId, workflowId, input, trigger, `engine:${trigger}`, triggerEvent)).run_id;
        } catch (e) {
          if ((e as { code?: string }).code === "workflow.disabled") return null;
          throw e;
        }
      });
      if (id) await this.o.queue.enqueue("workflows", "run", { runId: id, brandId, workflowId }, { jobId: `run:${id}` });
      return id;
    }
    const runId = await this.o.db.brand(brandId, async (tx) => {
      const cfg = await one<{ enabled: boolean }>(tx, "SELECT enabled FROM workflow_configs WHERE brand_id = $1 AND workflow_id = $2", [brandId, workflowId]);
      if (!cfg?.enabled) return null;
      const def = await one<{ definition_hash: string }>(tx, "SELECT definition_hash FROM workflows WHERE id = $1", [workflowId]);
      const row = await one<{ id: string }>(
        tx,
        `INSERT INTO workflow_runs (brand_id, workflow_id, status, trigger, trigger_event, input, definition_hash)
         VALUES ($1,$2,'queued',$3,$4,$5,$6) RETURNING id`,
        [brandId, workflowId, trigger, triggerEvent ?? null, input, def?.definition_hash ?? null],
      );
      return row!.id;
    });
    if (runId) await this.o.queue.enqueue("workflows", "run", { runId, brandId, workflowId }, { jobId: `run:${runId}` });
    return runId;
  }

  /** Executes (or resumes) one run. Safe to call twice: finished runs are left alone. */
  async executeRun(brandId: string, runId: string): Promise<RunResult | null> {
    const { db } = this.o;
    const claimed = await db.brand(brandId, async (tx) => {
      const run = await one<RunRow>(tx, "SELECT * FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId]);
      if (!run || FINAL.has(run.status) || run.status === "running") return null;
      let approval: { id: string; status: string; result: unknown } | null = null;
      if (run.status === "awaiting_approval") {
        if (!run.approval_id) return null;
        approval = await one<{ id: string; status: string; result: unknown }>(tx, "SELECT id, status, result FROM approval_requests WHERE id = $1", [run.approval_id]);
        if (!approval || approval.status === "pending") return null; // not decided yet
      }
      await tx.query("UPDATE workflow_runs SET status = 'running', attempts = attempts + 1, resume_at = NULL WHERE id = $1", [runId]);
      return { run, approval };
    });
    if (!claimed) return null;
    const { run, approval } = claimed;

    const custom = isCustom(run.workflow_id) ? await db.brand(brandId, (tx) => loadCustomDef(tx, run.workflow_id, run.workflow_version)) : null;
    if (!(custom ?? getDef(run.workflow_id))) {
      return this.finish(run, { status: "failed", error: { code: "unknown_workflow", message: `No engine definition for ${run.workflow_id}` } });
    }

    let result: RunResult;
    try {
      result = await runWorkflow(run.workflow_id, {
        brandId: run.brand_id,
        input: run.workflow_id === "MX-004" ? { ...(run.input ?? {}), engine_hashes: this.engineHashes() } : (run.input ?? {}),
        trigger: run.trigger ?? "manual",
        api: this.apiFor(run.brand_id, run.workflow_id, run.id),
        now: this.now,
        ...(this.o.sleep ? { sleep: this.o.sleep } : {}),
        runId: run.id,
        ...(custom ? { defs: (id: string) => (id === run.workflow_id ? custom : getDef(id)) } : {}),
        ...(run.state ? { resume: { state: run.state, ...(approval ? { approval: approval as never } : {}) } } : {}),
      });
    } catch (e) {
      result = { status: "failed", error: { code: "engine_error", message: (e as Error).message.slice(0, 500) } };
    }
    return this.finish(run, result);
  }

  private async finish(run: RunRow, r: RunResult): Promise<RunResult> {
    const final = FINAL.has(r.status);
    await this.o.db.brand(run.brand_id, async (tx) => {
      await tx.query(
        `UPDATE workflow_runs SET status = $2, output = COALESCE($3, output), error = $4, state = $5,
           resume_at = $6, approval_id = COALESCE($7, approval_id), finished_at = CASE WHEN $8 THEN now() ELSE NULL END
         WHERE id = $1`,
        [run.id, r.status, r.output === undefined ? null : JSON.stringify(r.output), r.error ?? null, final ? null : (r.state ?? null), r.resumeAt ?? null, r.approvalId ?? null, final],
      );
      if (r.status === "failed" || r.status === "blocked") {
        await audit(tx, {
          brandId: run.brand_id,
          actorKind: "workflow",
          actorId: run.workflow_id,
          action: `workflow.run_${r.status}`,
          targetType: "workflow_run",
          targetId: run.id,
          metadata: { error: r.error ?? null },
        });
      }
    });
    return r;
  }

  /**
   * Called every minute by the worker. Fires due cron workflows (once per minute per brand
   * and workflow, even across restarts) and re-queues waiting and decided-approval runs.
   */
  async tick(): Promise<{ fired: number; resumed: number }> {
    const { db, queue } = this.o;
    const now = this.now();
    const minute = new Date(Math.floor(now.getTime() / 60000) * 60000);
    let fired = 0;
    let resumed = 0;

    const enabled = await db.platform((tx) =>
      many<{ brand_id: string; workflow_id: string; timezone: string; last_fired: Date | null }>(
        tx,
        `SELECT c.brand_id, c.workflow_id, b.timezone, s.last_fired
           FROM workflow_configs c
           JOIN brands b ON b.id = c.brand_id AND b.status = 'active'
           LEFT JOIN workflow_schedules s ON s.brand_id = c.brand_id AND s.workflow_id = c.workflow_id
          WHERE c.enabled`,
      ),
    );
    for (const e of enabled) {
      const t = triggerOf(e.workflow_id);
      if (!t || t.type !== "cron") continue;
      if (e.last_fired && e.last_fired.getTime() >= minute.getTime()) continue;
      if (!cronMatches(t.detail, now, e.timezone || "UTC")) continue;
      const claimed = await db.brand(e.brand_id, (tx) =>
        tx.query(
          `INSERT INTO workflow_schedules (brand_id, workflow_id, last_fired) VALUES ($1,$2,$3)
           ON CONFLICT (brand_id, workflow_id) DO UPDATE SET last_fired = EXCLUDED.last_fired
             WHERE workflow_schedules.last_fired < EXCLUDED.last_fired`,
          [e.brand_id, e.workflow_id, minute],
        ),
      );
      if (claimed.rowCount === 1 && (await this.startRun(e.brand_id, e.workflow_id, "cron", { scheduled_for: minute.toISOString() }))) fired++;
    }

    // Custom workflows with a cron trigger (enabled version only).
    const custom = await db.platform((tx) => triggeredCustom(tx));
    for (const c of custom) {
      if (c.trigger.type !== "cron") continue;
      if (c.last_fired && c.last_fired.getTime() >= minute.getTime()) continue;
      let matches = false;
      try {
        matches = cronMatches(c.trigger.cron, now, c.timezone || "UTC");
      } catch {
        continue;
      }
      if (!matches) continue;
      const claimed = await db.brand(c.brand_id, (tx) =>
        tx.query(
          `INSERT INTO workflow_schedules (brand_id, workflow_id, last_fired) VALUES ($1,$2,$3)
           ON CONFLICT (brand_id, workflow_id) DO UPDATE SET last_fired = EXCLUDED.last_fired
             WHERE workflow_schedules.last_fired < EXCLUDED.last_fired`,
          [c.brand_id, c.id, minute],
        ),
      );
      if (claimed.rowCount === 1 && (await this.startRun(c.brand_id, c.id, "cron", { scheduled_for: minute.toISOString() }))) fired++;
    }

    const due = await db.platform((tx) =>
      many<{ id: string; brand_id: string; workflow_id: string }>(
        tx,
        `SELECT r.id, r.brand_id, r.workflow_id FROM workflow_runs r
          WHERE (r.status = 'waiting' AND r.resume_at <= $1)
             OR (r.status = 'awaiting_approval' AND EXISTS (
                   SELECT 1 FROM approval_requests a WHERE a.id = r.approval_id AND a.status <> 'pending'))
          LIMIT 500`,
        [now],
      ),
    );
    for (const r of due) {
      await queue.enqueue("workflows", "run", { runId: r.id, brandId: r.brand_id, workflowId: r.workflow_id }, { jobId: `resume:${r.id}:${minute.getTime()}` });
      resumed++;
    }
    return { fired, resumed };
  }

  /**
   * Drains the engine_events outbox (written by services inside their transactions) and
   * starts subscribing workflows. Rows are claimed with SKIP LOCKED, so several workers can
   * drain concurrently without double-starting a workflow.
   */
  async drainEvents(limit = 200): Promise<number> {
    const { db } = this.o;
    const events = await db.platform(async (tx) => {
      const rows = await many<{ id: number; brand_id: string; name: string; payload: Record<string, unknown> }>(
        tx,
        "SELECT id, brand_id, name, payload FROM engine_events WHERE dispatched_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED",
        [limit],
      );
      if (rows.length) await tx.query("UPDATE engine_events SET dispatched_at = now() WHERE id = ANY($1)", [rows.map((r) => r.id)]);
      return rows;
    });
    for (const e of events) {
      const runIds = await this.dispatchEvent(e.brand_id, e.name, { ...e.payload, event_id: e.id });
      if (runIds.length) await db.platform((tx) => tx.query("UPDATE engine_events SET run_ids = $2 WHERE id = $1", [e.id, runIds]));
    }
    return events.length;
  }

  /** Starts every enabled workflow of this brand that subscribes to the event. */
  async dispatchEvent(brandId: string, name: string, payload: Record<string, unknown>): Promise<string[]> {
    const runs: string[] = [];
    for (const workflowId of workflowsForEvent(name)) {
      const id = await this.startRun(brandId, workflowId, "event", payload, name);
      if (id) runs.push(id);
    }
    const custom = await this.o.db.brand(brandId, (tx) =>
      many<{ id: string }>(
        tx,
        `SELECT cw.id FROM custom_workflows cw JOIN custom_workflow_versions v ON v.workflow_id = cw.id AND v.version = cw.enabled_version
          WHERE cw.status = 'enabled' AND v.definition->'trigger'->>'type' = 'event' AND v.definition->'trigger'->>'event' = $1 ORDER BY cw.id`,
        [name],
      ),
    );
    for (const c of custom) {
      const id = await this.startRun(brandId, c.id, "event", payload, name);
      if (id) runs.push(id);
    }
    return runs;
  }
}
