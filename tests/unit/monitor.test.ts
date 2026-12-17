import { describe, expect, it } from "vitest";
import { changes, runChecks, type Level, type Probes } from "../../scripts/monitor.ts";

const NOW = Date.parse("2026-12-17T12:00:00Z");
const cfg = { apiUrl: "http://api", mcpUrl: "http://mcp", backupIntervalHours: 24, queueWaitingWarn: 100, queueFailedWarn: 10 };

function probes(over: Partial<Probes> = {}): Probes {
  return {
    async fetchJson(url) {
      if (url.endsWith("/readyz")) return { status: 200, body: { ok: true, database: "up", live_mode: false, outbound_paused: false, transport: "dry_run" } };
      return { status: 200, body: { ok: true } };
    },
    heartbeatAgeMs: async () => 5_000,
    queueCounts: async () => ({ outbound: { waiting: 0, failed: 0 } }),
    backupInfo: () => ({ lastSuccessAt: "2026-12-17T02:30:00Z", lastFailureAt: null }),
    now: () => NOW,
    ...over,
  };
}

const level = (rs: { name: string; level: Level }[], n: string) => rs.find((r) => r.name === n)?.level;

describe("monitor checks", () => {
  it("all green on a healthy stack and reports safety flags", async () => {
    const { results, flags } = await runChecks(probes(), cfg);
    expect(results.every((r) => r.level === "ok")).toBe(true);
    expect(flags).toEqual({ live_mode: false, outbound_paused: false, transport: "dry_run" });
  });

  it("flags a down database, unreachable MCP, dead worker, queue backlog and stale backup", async () => {
    const { results } = await runChecks(
      probes({
        async fetchJson(url) {
          if (url.endsWith("/readyz")) return { status: 503, body: { ok: false, database: "down" } };
          throw new Error("ECONNREFUSED");
        },
        heartbeatAgeMs: async () => 200_000,
        queueCounts: async () => ({ outbound: { waiting: 500, failed: 0 }, webhooks: { waiting: 0, failed: 20 } }),
        backupInfo: () => ({ lastSuccessAt: "2026-12-15T02:30:00Z", lastFailureAt: null }),
      }),
      cfg,
    );
    expect(level(results, "api")).toBe("critical");
    expect(level(results, "mcp")).toBe("critical");
    expect(level(results, "worker")).toBe("critical");
    expect(level(results, "queues")).toBe("warn");
    expect(level(results, "backup")).toBe("critical");
  });

  it("warns when the newest backup attempt failed after the last success", async () => {
    const { results } = await runChecks(probes({ backupInfo: () => ({ lastSuccessAt: "2026-12-17T02:30:00Z", lastFailureAt: "2026-12-17T03:00:00Z" }) }), cfg);
    expect(level(results, "backup")).toBe("warn");
  });

  it("alerts only on level changes, and stays quiet for a first all-ok run", () => {
    const prev = new Map<string, Level>();
    expect(changes(prev, [{ name: "api", level: "ok", detail: "up" }])).toEqual([]);
    expect(changes(prev, [{ name: "api", level: "critical", detail: "HTTP 503" }])).toEqual(["CRITICAL api: HTTP 503"]);
    expect(changes(prev, [{ name: "api", level: "critical", detail: "HTTP 503" }])).toEqual([]);
    expect(changes(prev, [{ name: "api", level: "ok", detail: "up" }])).toEqual(["RECOVERED api: up"]);
  });
});
