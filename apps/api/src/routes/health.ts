import type { FastifyInstance } from "fastify";
import { platformSetting } from "../db.ts";

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;

  app.get("/healthz", { schema: { tags: ["system"], summary: "Liveness" } }, async () => ({ ok: true }));

  app.get("/readyz", { schema: { tags: ["system"], summary: "Readiness: database reachable, live mode flags" } }, async (_req, reply) => {
    try {
      const flags = await deps.db.anonymous(async (tx) => ({
        live_mode: await platformSetting(tx, "live_mode", false),
        outbound_paused: await platformSetting(tx, "outbound_paused", false),
      }));
      return { ok: true, database: "up", ai_available: deps.ai.available, transport: deps.config.OUTBOUND_TRANSPORT, ...flags };
    } catch (e) {
      return reply.status(503).send({ ok: false, database: "down", error: (e as Error).message });
    }
  });
}
