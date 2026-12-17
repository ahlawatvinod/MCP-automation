/**
 * Operations monitor (compose service "monitor"). Every MONITOR_INTERVAL_S (60 s) it checks:
 *   api      GET {MONITOR_API_URL}/readyz      database up
 *   mcp      GET {MONITOR_MCP_URL}/healthz
 *   worker   heartbeat in Redis fresher than 90 s
 *   queues   waiting / failed jobs per BullMQ queue under thresholds
 *   backup   {MONITOR_BACKUP_DIR}/last-success younger than the backup interval + 2 h
 *   safety   reports live_mode / outbound_paused flips (info)
 * It posts only STATE CHANGES to ALERT_WEBHOOK_URL as {"text": "..."} (Slack-compatible), and
 * logs one JSON line per change plus a summary every 10 minutes. It never sends customer data.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Redis } from "ioredis";
import { redisConnection, QUEUE_NAMES } from "../apps/api/src/queues.ts";
import { HEARTBEAT_MAX_AGE_MS, lastBeat } from "../apps/worker/src/heartbeat.ts";

export type Level = "ok" | "warn" | "critical";
export interface CheckResult {
  name: string;
  level: Level;
  detail: string;
}

export interface Probes {
  fetchJson(url: string): Promise<{ status: number; body: unknown }>;
  heartbeatAgeMs(): Promise<number | null>;
  queueCounts(): Promise<Record<string, { waiting: number; failed: number }>>;
  backupInfo(): { lastSuccessAt: string | null; lastFailureAt: string | null };
  now(): number;
}

export interface MonitorConfig {
  apiUrl: string;
  mcpUrl: string;
  backupIntervalHours: number;
  queueWaitingWarn: number;
  queueFailedWarn: number;
}

async function httpCheck(p: Probes, name: string, url: string, okWhen: (b: unknown) => boolean): Promise<CheckResult> {
  try {
    const r = await p.fetchJson(url);
    if (r.status === 200 && okWhen(r.body)) return { name, level: "ok", detail: "up" };
    return { name, level: "critical", detail: `HTTP ${r.status}` };
  } catch (e) {
    return { name, level: "critical", detail: `unreachable: ${(e as Error).message.slice(0, 120)}` };
  }
}

/** Runs every check once. Pure apart from the injected probes, so it is unit-tested. */
export async function runChecks(p: Probes, c: MonitorConfig): Promise<{ results: CheckResult[]; flags: Record<string, unknown> }> {
  const results: CheckResult[] = [];
  let flags: Record<string, unknown> = {};
  results.push(
    await httpCheck(p, "api", `${c.apiUrl}/readyz`, (b) => {
      const body = b as { ok?: boolean; database?: string; live_mode?: unknown; outbound_paused?: unknown; transport?: unknown };
      flags = { live_mode: body.live_mode, outbound_paused: body.outbound_paused, transport: body.transport };
      return body.ok === true && body.database === "up";
    }),
  );
  results.push(await httpCheck(p, "mcp", `${c.mcpUrl}/healthz`, (b) => (b as { ok?: boolean }).ok === true));

  try {
    const age = await p.heartbeatAgeMs();
    results.push(
      age === null
        ? { name: "worker", level: "critical", detail: "no heartbeat" }
        : age > HEARTBEAT_MAX_AGE_MS
          ? { name: "worker", level: "critical", detail: `heartbeat ${Math.round(age / 1000)}s old` }
          : { name: "worker", level: "ok", detail: "alive" },
    );
  } catch (e) {
    results.push({ name: "worker", level: "critical", detail: `redis: ${(e as Error).message.slice(0, 120)}` });
  }

  try {
    const counts = await p.queueCounts();
    const busy = Object.entries(counts).filter(([, v]) => v.waiting > c.queueWaitingWarn).map(([k, v]) => `${k} ${v.waiting} waiting`);
    const failing = Object.entries(counts).filter(([, v]) => v.failed > c.queueFailedWarn).map(([k, v]) => `${k} ${v.failed} failed`);
    results.push(busy.length || failing.length ? { name: "queues", level: "warn", detail: [...busy, ...failing].join(", ") } : { name: "queues", level: "ok", detail: "normal" });
  } catch (e) {
    results.push({ name: "queues", level: "warn", detail: `unavailable: ${(e as Error).message.slice(0, 120)}` });
  }

  const b = p.backupInfo();
  const maxAgeMs = (c.backupIntervalHours + 2) * 3600_000;
  if (!b.lastSuccessAt) results.push({ name: "backup", level: "warn", detail: "no successful backup yet" });
  else {
    const age = p.now() - Date.parse(b.lastSuccessAt);
    const failedSince = b.lastFailureAt && Date.parse(b.lastFailureAt) > Date.parse(b.lastSuccessAt);
    results.push(
      age > maxAgeMs
        ? { name: "backup", level: "critical", detail: `last success ${Math.round(age / 3600_000)}h ago` }
        : failedSince
          ? { name: "backup", level: "warn", detail: "latest backup attempt failed" }
          : { name: "backup", level: "ok", detail: `last ${b.lastSuccessAt}` },
    );
  }
  return { results, flags };
}

/** Returns alert lines for checks whose level changed since the previous run. */
export function changes(prev: Map<string, Level>, results: CheckResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    const before = prev.get(r.name);
    if (before !== r.level && !(before === undefined && r.level === "ok")) {
      out.push(`${r.level === "ok" ? "RECOVERED" : r.level.toUpperCase()} ${r.name}: ${r.detail}`);
    }
    prev.set(r.name, r.level);
  }
  return out;
}

function readJson(file: string): { at?: string } | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as { at?: string };
  } catch {
    return null;
  }
}

async function main() {
  const env = process.env;
  const cfg: MonitorConfig = {
    apiUrl: env.MONITOR_API_URL ?? "http://localhost:8080",
    mcpUrl: env.MONITOR_MCP_URL ?? "http://localhost:8790",
    backupIntervalHours: Number(env.BACKUP_INTERVAL_HOURS ?? 24),
    queueWaitingWarn: Number(env.MONITOR_QUEUE_WAITING_WARN ?? 1000),
    queueFailedWarn: Number(env.MONITOR_QUEUE_FAILED_WARN ?? 50),
  };
  const intervalMs = Number(env.MONITOR_INTERVAL_S ?? 60) * 1000;
  const backupDir = env.MONITOR_BACKUP_DIR ?? "./backups";
  let webhook: URL | null = null;
  try {
    webhook = env.ALERT_WEBHOOK_URL ? new URL(env.ALERT_WEBHOOK_URL) : null;
    if (webhook && webhook.protocol !== "https:") throw new Error("must be https");
  } catch (e) {
    log({ msg: "ALERT_WEBHOOK_URL ignored", error: (e as Error).message });
    webhook = null;
  }
  const redis = new Redis({ ...redisConnection(env.REDIS_URL ?? "redis://localhost:6379"), maxRetriesPerRequest: 1, lazyConnect: false });
  const probes: Probes = {
    async fetchJson(url) {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    async heartbeatAgeMs() {
      return (await lastBeat(redis))?.ageMs ?? null;
    },
    async queueCounts() {
      const out: Record<string, { waiting: number; failed: number }> = {};
      for (const q of QUEUE_NAMES) {
        const [waiting, failed] = await Promise.all([redis.llen(`bull:mikxx-${q}:wait`), redis.zcard(`bull:mikxx-${q}:failed`)]);
        out[q] = { waiting, failed };
      }
      return out;
    },
    backupInfo() {
      const s = readJson(join(backupDir, "last-success"));
      const f = readJson(join(backupDir, "last-failure"));
      return { lastSuccessAt: s?.at ?? null, lastFailureAt: f?.at ?? null };
    },
    now: () => Date.now(),
  };

  const prev = new Map<string, Level>();
  let prevFlags = "";
  let lastSummary = 0;
  const tick = async () => {
    const { results, flags } = await runChecks(probes, cfg);
    const lines = changes(prev, results);
    const f = JSON.stringify(flags);
    if (prevFlags && f !== prevFlags) lines.push(`INFO safety flags changed: ${f}`);
    prevFlags = f;
    for (const line of lines) log({ msg: "alert", line });
    if (lines.length && webhook) {
      await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `Mikxx ${env.COMPOSE_PROJECT_NAME ?? "mikxx"}: ${lines.join(" | ")}` }), signal: AbortSignal.timeout(5000) }).catch((e) =>
        log({ msg: "alert webhook failed", error: (e as Error).message }),
      );
    }
    if (Date.now() - lastSummary > 600_000) {
      lastSummary = Date.now();
      log({ msg: "summary", checks: Object.fromEntries(results.map((r) => [r.name, r.level])), flags });
    }
  };
  log({ msg: "monitor started", interval_s: intervalMs / 1000, alerts: webhook ? webhook.host : "log only" });
  for (;;) {
    await tick().catch((e) => log({ msg: "tick failed", error: (e as Error).message }));
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function log(o: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), service: "mikxx-monitor", ...o }) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    log({ msg: "monitor failed to start", error: (e as Error).message });
    process.exit(1);
  });
}
