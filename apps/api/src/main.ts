import { pathToFileURL } from "node:url";
import { buildApp } from "./app.ts";
import { ClaudeSupportAI } from "./ai/claude.ts";
import { loadConfig, type Config } from "./config.ts";
import { Db } from "./db.ts";
import type { Deps, JobQueue } from "./deps.ts";
import { GraphMetaGateway } from "./integrations/meta/gateway.ts";
import { DirectConnectorGateway } from "./integrations/direct/gateway.ts";
import { BullJobQueue } from "./queues.ts";

/**
 * Production dependencies, shared by the API and the worker.
 * Nothing here contacts Meta or Anthropic at start-up; credentials are per brand and are
 * read only when a call is made.
 */
export function buildProductionDeps(config: Config, opts: { queue?: JobQueue; poolSize?: number } = {}): Deps {
  const masterKey = Buffer.from(config.MIKXX_MASTER_KEY, "base64");
  if (masterKey.length !== 32) throw new Error("MIKXX_MASTER_KEY must be 32 bytes, base64-encoded");
  const db = Db.connect(config.DATABASE_URL, opts.poolSize ?? 10);
  const meta = new GraphMetaGateway({ baseUrl: config.META_GRAPH_BASE_URL, version: config.META_GRAPH_VERSION });
  // Keys are resolved per brand on each call (brand vault -> platform vault -> env), so the
  // Claude client is always built; a brand without any key hands every conversation to a person.
  const ai = new ClaudeSupportAI({ model: config.CLAUDE_MODEL, effort: config.CLAUDE_EFFORT, timeoutMs: config.AI_TIMEOUT_MS });
  const queue = opts.queue ?? new BullJobQueue(config.REDIS_URL);
  const connectors = new DirectConnectorGateway();
  return { config, db, meta, ai, connectors, queue, masterKey, now: () => new Date() };
}

/** Installs SIGINT/SIGTERM handlers that run `stop` once, with a hard deadline. */
export function onShutdown(stop: () => Promise<void>, log: (msg: string) => void, deadlineMs = 25_000): void {
  let stopping = false;
  const handler = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, shutting down`);
    const timer = setTimeout(() => {
      log("shutdown deadline passed, exiting");
      process.exit(1);
    }, deadlineMs);
    timer.unref();
    stop()
      .then(() => process.exit(0))
      .catch((e) => {
        log(`shutdown error: ${(e as Error).message}`);
        process.exit(1);
      });
  };
  process.once("SIGINT", () => handler("SIGINT"));
  process.once("SIGTERM", () => handler("SIGTERM"));
}

async function main() {
  const config = loadConfig();
  const deps = buildProductionDeps(config);
  const app = await buildApp({ deps, logger: true });

  if (!config.ANTHROPIC_API_KEY) app.log.warn("ANTHROPIC_API_KEY not set: AI replies need a platform (setup wizard) or brand Anthropic key; brands without one escalate every conversation to a human");
  if (!config.META_APP_SECRET) app.log.warn("META_APP_SECRET not set: POST /webhooks/meta answers 503");
  if (config.OUTBOUND_TRANSPORT === "dry_run") app.log.warn("OUTBOUND_TRANSPORT=dry_run: messages are recorded, never sent to Meta");

  onShutdown(
    async () => {
      await app.close();
      await deps.queue.close();
      await deps.db.close();
    },
    (m) => app.log.info(m),
  );

  await app.listen({ port: config.PORT, host: config.HOST });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // Configuration errors name the variable, never its value.
    console.error(`mikxx-api failed to start: ${(e as Error).message}`);
    process.exit(1);
  });
}
