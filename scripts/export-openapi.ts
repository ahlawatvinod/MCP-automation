/** Writes docs/openapi.json from the registered Fastify routes. Needs no database or network. */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { buildApp } from "../apps/api/src/app.ts";
import { loadConfig } from "../apps/api/src/config.ts";
import { Db } from "../apps/api/src/db.ts";
import { UnavailableAI } from "../apps/api/src/ai/unavailable.ts";
import { MemoryJobQueue } from "../apps/api/src/queues.ts";
import type { MetaGateway } from "../apps/api/src/deps.ts";

const config = loadConfig({
  NODE_ENV: "development",
  DATABASE_URL: "postgres://unused@localhost:1/unused",
  JWT_SECRET: randomBytes(24).toString("hex"),
  MIKXX_MASTER_KEY: randomBytes(32).toString("base64"),
} as NodeJS.ProcessEnv);
const offline = new Proxy({}, { get: () => () => Promise.reject(new Error("offline")) }) as MetaGateway;
const db = Db.connect(config.DATABASE_URL, 1);
const app = await buildApp({ deps: { config, db, meta: offline, ai: new UnavailableAI(), connectors: offline as never, queue: new MemoryJobQueue(), masterKey: Buffer.from(config.MIKXX_MASTER_KEY, "base64"), now: () => new Date() } });
await app.ready();
const spec = app.swagger() as { paths?: Record<string, unknown> };
writeFileSync(new URL("../docs/openapi.json", import.meta.url), JSON.stringify(spec, null, 2) + "\n");
console.log(`docs/openapi.json: ${Object.keys(spec.paths ?? {}).length} paths`);
await app.close();
await db.close();
