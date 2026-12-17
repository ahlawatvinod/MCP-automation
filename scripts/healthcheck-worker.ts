/** Docker healthcheck for the worker: exits 0 when the heartbeat in Redis is fresh. */
import { Redis } from "ioredis";
import { HEARTBEAT_MAX_AGE_MS, lastBeat } from "../apps/worker/src/heartbeat.ts";
import { redisConnection } from "../apps/api/src/queues.ts";

const redis = new Redis({ ...redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379"), maxRetriesPerRequest: 1, connectTimeout: 3000 });
try {
  const b = await lastBeat(redis);
  if (!b || b.ageMs > HEARTBEAT_MAX_AGE_MS) {
    console.error(b ? `stale heartbeat (${Math.round(b.ageMs / 1000)}s)` : "no heartbeat");
    process.exitCode = 1;
  }
} catch (e) {
  console.error(`redis: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  redis.disconnect();
}
