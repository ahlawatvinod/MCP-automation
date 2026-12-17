import type { Redis } from "ioredis";

/** Redis key the worker refreshes every sweep; read by scripts/healthcheck-worker.ts and the monitor. */
export const HEARTBEAT_KEY = "mikxx:worker:heartbeat";
/** Considered dead when older than this (3 missed 20 s sweeps). */
export const HEARTBEAT_MAX_AGE_MS = 90_000;

export async function beat(redis: Redis, info: Record<string, unknown> = {}): Promise<void> {
  await redis.set(HEARTBEAT_KEY, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...info }), "PX", HEARTBEAT_MAX_AGE_MS * 4);
}

export async function lastBeat(redis: Redis): Promise<{ at: string; ageMs: number } | null> {
  const raw = await redis.get(HEARTBEAT_KEY);
  if (!raw) return null;
  const at = (JSON.parse(raw) as { at: string }).at;
  return { at, ageMs: Date.now() - Date.parse(at) };
}
