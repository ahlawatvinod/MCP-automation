import { DelayedError, UnrecoverableError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { loadConfig } from "../../api/src/config.ts";
import type { QueueName } from "../../api/src/deps.ts";
import { GraphApiError } from "../../api/src/integrations/meta/gateway.ts";
import { buildProductionDeps, onShutdown } from "../../api/src/main.ts";
import { QUEUE_NAMES, redisConnection } from "../../api/src/queues.ts";
import { expireStaleApprovals, makeProcessors, RetryLater } from "./processors.ts";
import { BrandRateLimiter } from "./rate-limit.ts";
import { beat } from "./heartbeat.ts";
import { buildApp } from "../../api/src/app.ts";
import { EngineHost } from "../../api/src/engine/host.ts";
import { scheduleDailyMetaSync } from "../../api/src/services/meta-sync.ts";

const CONCURRENCY: Record<QueueName, number> = { outbound: 20, webhooks: 10, campaigns: 2, publishing: 2, kb: 2, workflows: 5, meta: 2 };
// Every 20s: approval expiry, cron schedules (idempotent per minute) and run resumption.
const SWEEP_EVERY_MS = 20_000;

function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}) {
  // Structured, one line per event. Job data carries ids only, never tokens or message bodies.
  process.stdout.write(JSON.stringify({ level, time: new Date().toISOString(), service: "mikxx-worker", msg, ...extra }) + "\n");
}

async function main() {
  const config = loadConfig();
  const deps = buildProductionDeps(config, { poolSize: 20 });
  const redis = new Redis(redisConnection(config.REDIS_URL));
  const limiter = new BrandRateLimiter(redis);
  // The workflow engine calls the API in-process (no network hop, same checks as any client).
  const engineEnabled = process.env.ENGINE_ENABLED !== "false";
  const app = engineEnabled ? await buildApp({ deps }) : null;
  if (app) await app.ready();
  const engine = app ? new EngineHost({ app, db: deps.db, queue: deps.queue }) : undefined;
  const processors = makeProcessors(deps, limiter, engine);

  if (config.OUTBOUND_TRANSPORT === "dry_run") log("warn", "OUTBOUND_TRANSPORT=dry_run: deliveries are recorded, never sent to Meta");

  const workers = QUEUE_NAMES.map((queue) => {
    const w = new Worker(
      `mikxx-${queue}`,
      async (job: Job, token?: string) => {
        try {
          return await processors[queue]({ name: job.name, data: job.data as Record<string, unknown> });
        } catch (e) {
          if (e instanceof RetryLater) {
            // Not a failure: wait for the brand's next rate window without spending an attempt.
            await job.moveToDelayed(Date.now() + e.delayMs, token);
            throw new DelayedError();
          }
          // Permanent Graph errors (bad token, policy, invalid request) will not succeed on retry.
          if (e instanceof GraphApiError && !e.retryable) throw new UnrecoverableError(e.message);
          throw e;
        }
      },
      { connection: redisConnection(config.REDIS_URL), concurrency: CONCURRENCY[queue] },
    );
    w.on("failed", (job, err) => log("warn", "job failed", { queue, job: job?.id, name: job?.name, attempts: job?.attemptsMade, error: err.message.slice(0, 300) }));
    w.on("error", (err) => log("error", "worker error", { queue, error: err.message }));
    return w;
  });

  const sweep = async () => {
    await beat(redis, { engine: Boolean(engine) }).catch((e) => log("warn", "heartbeat failed", { error: (e as Error).message }));
    try {
      const n = await expireStaleApprovals(deps);
      if (n) log("info", "expired stale approvals", { count: n });
    } catch (e) {
      log("error", "approval sweep failed", { error: (e as Error).message });
    }
    try {
      // Daily read-only Meta sync at ~02:30 brand time (idempotent per brand-local day).
      const n = await scheduleDailyMetaSync(deps);
      if (n) log("info", "meta sync queued", { brands: n });
    } catch (e) {
      log("error", "meta sync scheduling failed", { error: (e as Error).message });
    }
    if (engine) {
      try {
        const t = await engine.tick();
        if (t.fired || t.resumed) log("info", "workflow engine tick", t);
      } catch (e) {
        log("error", "workflow engine tick failed", { error: (e as Error).message });
      }
    }
  };
  await sweep();
  const timer = setInterval(sweep, SWEEP_EVERY_MS);
  // Event outbox: start subscribing workflows within ~2s of the change committing.
  let draining = false;
  const drain = async () => {
    if (!engine || draining) return;
    draining = true;
    try {
      const n = await engine.drainEvents();
      if (n) log("info", "workflow events dispatched", { count: n });
    } catch (e) {
      log("error", "workflow event drain failed", { error: (e as Error).message });
    } finally {
      draining = false;
    }
  };
  const eventTimer = setInterval(drain, 2_000);

  onShutdown(
    async () => {
      clearInterval(timer);
      clearInterval(eventTimer);
      await Promise.all(workers.map((w) => w.close()));
      await app?.close();
      await deps.queue.close();
      redis.disconnect();
      await deps.db.close();
    },
    (m) => log("info", m),
  );
  log("info", "worker started", { queues: QUEUE_NAMES, engine: Boolean(engine) });
}

main().catch((e) => {
  log("error", `mikxx-worker failed to start: ${(e as Error).message}`);
  process.exit(1);
});
