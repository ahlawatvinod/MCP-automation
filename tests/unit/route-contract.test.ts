import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.ts";
import { UnavailableAI } from "../../apps/api/src/ai/unavailable.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { Db } from "../../apps/api/src/db.ts";
import type { MetaGateway } from "../../apps/api/src/deps.ts";
import { MemoryJobQueue } from "../../apps/api/src/queues.ts";
import { ALL_TOOLS as TOOLS } from "../../apps/mcp/src/tools/index.ts";
import { API } from "../../workflows/catalog/api.ts";

/**
 * Cross-check: every endpoint the workflow engine and the MCP server call is a route the API
 * actually registers (method + path). Catches drift between the three without a database.
 */
let app: FastifyInstance;
let db: Db;
const routes = new Set<string>();
const norm = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}|:[A-Za-z_]+/g, "{}").replace(/\/$/, "")}`;

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: "postgres://unused@localhost:1/unused", JWT_SECRET: randomBytes(24).toString("hex"), MIKXX_MASTER_KEY: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv);
  db = Db.connect(config.DATABASE_URL, 1);
  const offline = new Proxy({}, { get: () => () => Promise.reject(new Error("offline")) }) as MetaGateway;
  app = await buildApp({ deps: { config, db, meta: offline, ai: new UnavailableAI(), connectors: offline as never, queue: new MemoryJobQueue(), masterKey: randomBytes(32), now: () => new Date() } });
  await app.ready();
  const spec = app.swagger() as { paths: Record<string, Record<string, unknown>> };
  for (const [path, ops] of Object.entries(spec.paths)) for (const m of Object.keys(ops)) routes.add(norm(m, path));
});
afterAll(async () => {
  await app.close();
  await db.close();
});

describe("route contract", () => {
  it("every workflow engine endpoint exists in the API", () => {
    const missing = Object.entries(API).filter(([, e]) => !routes.has(norm(e.method, e.path))).map(([k, e]) => `${k}: ${e.method} ${e.path}`);
    expect(missing).toEqual([]);
  });

  it("every MCP tool calls an endpoint that exists in the API", () => {
    const missing: string[] = [];
    for (const t of TOOLS) {
      const sample = Object.fromEntries(Object.keys(t.input.shape).map((k) => [k, "x"]));
      let call;
      try {
        call = t.call(sample as never);
      } catch {
        continue;
      }
      if (!routes.has(norm(call.method, call.path))) missing.push(`${t.name}: ${call.method} ${call.path}`);
    }
    expect(missing).toEqual([]);
  });
});
