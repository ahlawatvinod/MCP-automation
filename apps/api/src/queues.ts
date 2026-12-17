import { Queue } from "bullmq";
import type { JobQueue, QueueName } from "./deps.ts";

export const QUEUE_NAMES: QueueName[] = ["outbound", "campaigns", "webhooks", "publishing", "kb", "workflows", "meta"];

export function redisConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

/** BullMQ-backed queue used in production. Jobs retry with exponential backoff. */
export class BullJobQueue implements JobQueue {
  private queues = new Map<QueueName, Queue>();
  constructor(private redisUrl: string) {}

  private q(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(`mikxx-${name}`, {
        connection: redisConnection(this.redisUrl),
        defaultJobOptions: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 1000, removeOnFail: 5000 },
      });
      this.queues.set(name, q);
    }
    return q;
  }

  async enqueue(queue: QueueName, name: string, data: Record<string, unknown>, opts: { delayMs?: number; jobId?: string } = {}) {
    await this.q(queue).add(name, data, { delay: opts.delayMs, jobId: opts.jobId });
  }

  async close() {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

/** In-process queue for tests: records jobs; a test drains them explicitly. */
export class MemoryJobQueue implements JobQueue {
  jobs: { queue: QueueName; name: string; data: Record<string, unknown> }[] = [];
  async enqueue(queue: QueueName, name: string, data: Record<string, unknown>) {
    this.jobs.push({ queue, name, data });
  }
  take(queue?: QueueName) {
    const out = this.jobs.filter((j) => !queue || j.queue === queue);
    this.jobs = this.jobs.filter((j) => queue && j.queue !== queue);
    return out;
  }
  async close() {}
}
