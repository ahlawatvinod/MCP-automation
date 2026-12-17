import { promises as dns } from "node:dns";
import tls from "node:tls";
import { badRequest } from "../../errors.ts";
import { registerSetupItem, type SetupItem, type SetupState } from "../setup.ts";
import { patchRecord, readRecord, result } from "./common.ts";

/**
 * Domain and server: read-only. "test"/"refresh" check each public origin (API and, when set,
 * MCP): DNS A records, HTTPS GET /healthz with a 5 s timeout, and the TLS certificate expiry.
 * The probes are injectable so tests never touch the network. An origin that cannot be reached
 * is reported as "not deployed yet", never as working.
 */
export interface DomainProbes {
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<{ status: number }>;
  resolve4: (host: string) => Promise<string[]>;
  tlsExpiry: (host: string, port: number) => Promise<Date | null>;
}

const TIMEOUT_MS = 5000;

const defaultProbes: DomainProbes = {
  fetch: (url, init) => fetch(url, { ...init, redirect: "manual" }),
  resolve4: (host) => dns.resolve4(host),
  tlsExpiry: (host, port) =>
    new Promise((resolve) => {
      const socket = tls.connect({ host, port, servername: host, timeout: TIMEOUT_MS }, () => {
        const cert = socket.getPeerCertificate();
        socket.destroy();
        resolve(cert?.valid_to ? new Date(cert.valid_to) : null);
      });
      socket.on("error", () => resolve(null));
      socket.on("timeout", () => (socket.destroy(), resolve(null)));
    }),
};
let probes: DomainProbes = defaultProbes;

/** Tests inject fakes; null restores the real probes. */
export function setDomainProbes(p: Partial<DomainProbes> | null): void {
  probes = p ? { ...defaultProbes, ...p } : defaultProbes;
}

interface OriginCheck {
  name: string;
  url: string;
  host: string;
  https: boolean;
  ipv4: string[];
  healthz: number | null;
  reachable: boolean;
  tls_days_left: number | null;
  error: string | null;
}

const isLocal = (host: string) => host === "localhost" || host.endsWith(".local") || /^127\.|^0\.0\.0\.0$|^\[?::1\]?$/.test(host);

async function withTimeout<T>(p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS)))]);
  } finally {
    clearTimeout(t);
  }
}

async function checkOrigin(name: string, raw: string, now: Date): Promise<OriginCheck> {
  const u = new URL(raw);
  const out: OriginCheck = { name, url: u.origin, host: u.hostname, https: u.protocol === "https:", ipv4: [], healthz: null, reachable: false, tls_days_left: null, error: null };
  if (isLocal(u.hostname)) {
    out.error = "local address: not deployed yet";
    return out;
  }
  try {
    out.ipv4 = await withTimeout(probes.resolve4(u.hostname));
  } catch (e) {
    out.error = `DNS: ${(e as { code?: string }).code ?? (e as Error).message}`;
    return out;
  }
  if (!out.https) out.error = "not HTTPS";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await probes.fetch(`${u.origin}/healthz`, { signal: ctrl.signal });
    out.healthz = res.status;
    out.reachable = res.status === 200;
    if (!out.reachable) out.error ??= `healthz returned ${res.status}`;
  } catch (e) {
    out.error ??= `unreachable: ${(e as Error).name === "AbortError" ? "timeout" : (e as Error).message.slice(0, 120)}`;
  } finally {
    clearTimeout(timer);
  }
  if (out.https && out.reachable) {
    const exp = await withTimeout(probes.tlsExpiry(u.hostname, Number(u.port || 443))).catch(() => null);
    if (exp) out.tls_days_left = Math.floor((exp.getTime() - now.getTime()) / 86400_000);
  }
  return out;
}

function origins(config: { PUBLIC_BASE_URL: string }): { name: string; url: string }[] {
  const list = [{ name: "api", url: config.PUBLIC_BASE_URL }];
  const mcp = (config as Record<string, unknown>).MCP_PUBLIC_URL ?? process.env.MCP_PUBLIC_URL;
  if (typeof mcp === "string" && mcp) list.push({ name: "mcp", url: mcp });
  return list;
}

const domainItem: SetupItem = {
  id: "domain-server",
  scope: "platform",
  group: "platform",
  title: "Domain and server",
  order: 60,
  actions: () => [
    { id: "test", label: "Check now" },
    { id: "refresh", label: "Refresh" },
  ],
  async status(ctx) {
    const rec = await readRecord(ctx.tx, "domain-server");
    const checks = (rec.checks as OriginCheck[] | undefined) ?? null;
    const list = origins(ctx.deps.config);
    const allOk = checks?.length ? checks.every((c) => c.reachable && c.https) : false;
    const anyLocal = list.some((o) => isLocal(new URL(o.url).hostname));
    const state: SetupState = !checks ? (anyLocal ? "not_started" : "in_progress") : allOk ? "verified" : "error";
    const notDeployed = checks?.some((c) => !c.reachable);
    return {
      state,
      summary: !checks ? (anyLocal ? "Not deployed yet (local address)" : "Run a check") : allOk ? "Reachable over HTTPS" : notDeployed ? "Not deployed yet or unreachable" : "Check failed",
      masked: Object.fromEntries(list.map((o) => [o.name, new URL(o.url).origin])),
      last_test_at: rec.last_test?.at ?? null,
      last_sync_at: null,
      error: rec.last_error ?? null,
      permissions: null,
      entries: (checks ?? []).map((c) => ({
        id: c.name,
        label: c.url,
        state: (c.reachable && c.https ? "verified" : "error") as SetupState,
        masked: {
          ipv4: c.ipv4.join(", ") || "none",
          healthz: c.healthz === null ? "no answer" : String(c.healthz),
          ...(c.tls_days_left !== null ? { tls_days_left: String(c.tls_days_left) } : {}),
        },
        error: c.error ? { code: "check", message: c.error, at: rec.last_test?.at ?? null } : null,
      })),
    };
  },
  async run(_ctx, action) {
    throw badRequest(`Unsupported action ${action}`);
  },
  async runDirect(ctx, action) {
    if (action !== "test" && action !== "refresh") return undefined;
    const now = ctx.deps.now();
    const checks = await Promise.all(origins(ctx.deps.config).map((o) => checkOrigin(o.name, o.url, now)));
    const ok = checks.every((c) => c.reachable && c.https);
    const at = now.toISOString();
    const firstErr = checks.find((c) => c.error);
    await ctx.deps.db.platform((tx) =>
      patchRecord(tx, "domain-server", { checks, last_test: { ok, at }, last_error: ok ? null : { code: "domain_check", message: `${firstErr?.name}: ${firstErr?.error}`, at } }, ctx.principal.id),
    );
    return ok ? result(true, "verified", "Reachable over HTTPS", { checks }) : result(false, "error", firstErr?.error ?? "Check failed", { checks });
  },
};

registerSetupItem(domainItem);
