import type { EngineHost } from "../../api/src/engine/host.ts";
import { audit, one, platformSetting } from "../../api/src/db.ts";
import type { Deps, QueueName } from "../../api/src/deps.ts";
import { processCampaignJob } from "../../api/src/services/campaigns.ts";
import { processWebhookEvent } from "../../api/src/services/inbound.ts";
import { updateDocument, getDocumentContent } from "../../api/src/services/kb.ts";
import { DeliveryBackoff, deliverMessage } from "../../api/src/services/messaging.ts";
import { processPublishJob } from "../../api/src/services/social.ts";
import { processConnectorDelivery } from "../../api/src/services/direct-connectors.ts";
import { runScheduledMetaSync } from "../../api/src/services/meta-sync.ts";
import type { BrandRateLimiter } from "./rate-limit.ts";

export const DEFAULT_WA_PER_SECOND = 20;

/** Thrown when a job must wait for the brand's rate window; the runner re-delays it. */
export class RetryLater extends Error {
  constructor(readonly delayMs: number) {
    super(`rate limited, retry in ${delayMs}ms`);
  }
}

export interface JobLike {
  name: string;
  data: Record<string, unknown>;
}

/** The brand's send rate: brand setting, capped by the platform default. */
export async function brandSendRate(deps: Deps, brandId: string): Promise<number> {
  return deps.db.brand(brandId, async (tx) => {
    const limits = await platformSetting<{ wa_messages_per_second?: number }>(tx, "default_rate_limits", {});
    const platform = Number(limits.wa_messages_per_second) || DEFAULT_WA_PER_SECOND;
    const b = await one<{ settings: Record<string, unknown> }>(tx, "SELECT settings FROM brands WHERE id = $1", [brandId]);
    const own = Number(b?.settings?.wa_messages_per_second);
    return Number.isFinite(own) && own > 0 ? Math.min(own, platform) : platform;
  });
}

function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v) throw new Error(`job data missing ${field}`);
  return v;
}

/**
 * One function per queue. They hold no BullMQ types, so tests drive them directly and the
 * same code runs in the worker process.
 */
export function makeProcessors(deps: Deps, limiter: BrandRateLimiter, engine?: EngineHost): Record<QueueName, (job: JobLike) => Promise<unknown>> {
  return {
    // Built-in workflow engine: run/resume a workflow run, or fan an event out to subscribers.
    workflows: async (job) => {
      if (!engine) throw new Error("workflow engine is not enabled in this worker");
      const brandId = str(job.data.brandId, "brandId");
      if (job.name === "run") return engine.executeRun(brandId, str(job.data.runId, "runId"));
      if (job.name === "event") return engine.dispatchEvent(brandId, str(job.data.name, "name"), (job.data.payload ?? {}) as Record<string, unknown>);
      throw new Error(`unknown workflows job ${job.name}`);
    },
    outbound: async (job) => {
      const brandId = str(job.data.brandId, "brandId");
      // Direct connectors (email, Telegram, webhooks, website API): one delivery row per job.
      if (job.name === "connector") return processConnectorDelivery(deps, brandId, str(job.data.deliveryId, "deliveryId"));
      const messageId = str(job.data.messageId, "messageId");
      const rate = await brandSendRate(deps, brandId);
      const slot = await limiter.take(brandId, rate);
      if (!slot.allowed) throw new RetryLater(slot.retryInMs);
      try {
        return await deliverMessage(deps, { brandId, messageId });
      } catch (e) {
        // Meta rate limits: wait as told (bounded attempts live on the message). A throughput
        // limit holds the brand's whole lane so other queued messages do not hit it too.
        if (e instanceof DeliveryBackoff) {
          if (e.scope === "phone") await limiter.cooldown(brandId, e.delayMs);
          throw new RetryLater(e.delayMs);
        }
        throw e;
      }
    },
    webhooks: async (job) => processWebhookEvent(deps, Number(job.data.eventId)),
    campaigns: async (job) => processCampaignJob(deps, job.data),
    publishing: async (job) => processPublishJob(deps, { brandId: str(job.data.brandId, "brandId"), postId: str(job.data.postId, "postId") }),
    kb: async (job) => {
      // reindex: re-chunk a document after a chunker change, keeping its content.
      if (job.name !== "reindex") throw new Error(`unknown kb job ${job.name}`);
      const brandId = str(job.data.brandId, "brandId");
      const documentId = str(job.data.documentId, "documentId");
      return deps.db.brand(brandId, async (tx) => {
        const content = await getDocumentContent(tx, documentId);
        return updateDocument(tx, brandId, documentId, { content }, { kind: "workflow", id: "worker:kb.reindex" });
      });
    },
    // Daily read-only Meta sync (ad spend, health, insights) for one brand-local day.
    meta: async (job) => {
      if (job.name !== "daily") throw new Error(`unknown meta job ${job.name}`);
      return runScheduledMetaSync(deps, str(job.data.brandId, "brandId"), str(job.data.day, "day"));
    },
  };
}

/** Expires pending approvals past their deadline. Runs in platform context (all brands). */
export async function expireStaleApprovals(deps: Deps): Promise<number> {
  return deps.db.platform(async (tx) => {
    const r = await tx.query<{ id: string; brand_id: string | null; action: string }>(
      "UPDATE approval_requests SET status = 'expired' WHERE status = 'pending' AND expires_at < $1 RETURNING id, brand_id, action",
      [deps.now()],
    );
    for (const row of r.rows) {
      await audit(tx, { brandId: row.brand_id, actorKind: "system", actorId: "worker:sweeper", action: "approval.expired", targetType: "approval_request", targetId: row.id, metadata: { action: row.action } });
    }
    return r.rowCount ?? 0;
  });
}
