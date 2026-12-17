import type { FastifyInstance } from "fastify";
import { verifyMetaSignature } from "@mikxx/core";
import { recordWebhookEvents, splitWebhook } from "../services/inbound.ts";
import { webhookSecrets } from "../services/setup-items/meta-secrets.ts";

/**
 * Meta webhooks (WhatsApp Cloud API, Pages leadgen). One callback URL for every brand:
 * events are routed to a brand by phone_number_id / page id via channel_accounts.
 */
export default async function webhookRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;

  app.get("/webhooks/meta", { schema: { tags: ["webhooks"], summary: "Meta subscription verification handshake" } }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    // Setup wizard vault value first, META_WEBHOOK_VERIFY_TOKEN as fallback (cached 60 s).
    const expected = (await webhookSecrets(deps)).verifyToken;
    if (!expected) return reply.status(503).send({ error: { code: "not_configured", message: "Webhook verify token is not configured" } });
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === expected && q["hub.challenge"]) {
      return reply.type("text/plain").send(q["hub.challenge"]);
    }
    return reply.status(403).send({ error: { code: "forbidden", message: "Verification failed" } });
  });

  app.post("/webhooks/meta", { schema: { tags: ["webhooks"], summary: "Meta event delivery (X-Hub-Signature-256 required)" } }, async (req, reply) => {
    const secret = (await webhookSecrets(deps)).appSecret;
    if (!secret) return reply.status(503).send({ error: { code: "not_configured", message: "Meta app secret is not configured" } });
    const sig = req.headers["x-hub-signature-256"];
    if (!req.rawBody || !verifyMetaSignature(req.rawBody, typeof sig === "string" ? sig : undefined, secret)) {
      req.log.warn({ ip: req.ip }, "webhook signature rejected");
      return reply.status(401).send({ error: { code: "bad_signature", message: "Invalid signature" } });
    }
    const events = splitWebhook(req.body);
    const stored = await recordWebhookEvents(deps, events);
    let queued = 0;
    for (const s of stored) {
      if (!s.duplicate && s.brandId && s.id) {
        await deps.queue.enqueue("webhooks", "meta-event", { eventId: s.id }, { jobId: `wh-${s.id}` });
        queued++;
      }
    }
    const unknown = stored.filter((s) => !s.duplicate && !s.brandId).length;
    if (unknown) req.log.warn({ unknown }, "webhook events for unknown channels stored without processing");
    return { received: events.length, queued, duplicates: stored.filter((s) => s.duplicate).length };
  });
}
