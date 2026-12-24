/*
 * MIKXX Connect 1.0: reports a website's status to mikxx.com.
 *
 * One file, no dependencies, Web Crypto and fetch only: copy it into any
 * Node 20+, Deno, Bun or edge project, or reimplement the documented HTTPS
 * contract (docs/MIKXX_API_CONTRACT.md) in any language.
 *
 * Independence rules this file keeps:
 * - It never throws because mikxx.com is down. Failed sends go to a local
 *   queue and are retried later; the caller gets a result object.
 * - It only reads what the website hands it. It has no access to the
 *   website's database and changes nothing on the website.
 * - Management requests it fetches are returned to the website with their
 *   signature checked. Acting on them is the website's own decision.
 */

import { buildProgress, parseProgressReport, type ProgressData, type ProgressInput } from "./progress.ts";

export * from "./progress.ts";

export const CONNECTOR_VERSION = "2.0.0";

export type ConnectOptions = {
  /** For example https://mikxx.com */
  baseUrl: string;
  projectId: string;
  keyId: string;
  secret: string;
  /** Where failed sends wait. Omit to keep the queue in memory only. */
  queue?: QueueStorage;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Remembers what was last sent, for incremental sync. Omit to keep it in memory only. */
  state?: StateStorage;
};

export interface StateStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export function memoryState(): StateStorage {
  const m = new Map<string, string>();
  return { get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v) };
}

/** What a website lets mikxx.com ask of it. Anything not listed is refused. */
export type ActionPolicy = {
  /** Handlers by action type. A handler does the work and returns what happened. */
  handlers: Record<string, (a: IncomingAction) => Promise<{ status: "completed" | "failed" | "rejected"; detail: string; evidence?: string }>>;
  /** The website's own hold switch. While true, every request is refused. */
  onHold?: () => boolean | Promise<boolean>;
  /** Types that need a person to approve in the website's admin first; return true once approved. */
  approved?: (a: IncomingAction) => boolean | Promise<boolean>;
  needsApproval?: string[];
  /** Most requests handled in one run (a resource budget). Default 5. */
  maxPerRun?: number;
};

export interface QueueStorage {
  load(): Promise<QueuedRequest[]>;
  save(items: QueuedRequest[]): Promise<void>;
}

export type QueuedRequest = { path: string; body: string; firstTriedAt: string; attempts: number };

export type SendResult =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; queued: boolean; status: number | null; error: string };

export type ReportInput = { reportId: string; generatedAt: string; data: Record<string, unknown> };

export type IncomingAction = {
  actionId: string;
  projectId: string;
  type: string;
  params: Record<string, string | boolean>;
  expiresAt: string;
  signature: string;
  requestedBy: string;
  authorizedBy: string;
  createdAt: string;
};

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
const nonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/[+/=]/g, (c) => (c === "+" ? "-" : c === "/" ? "_" : ""));

/** Responses worth retrying later. Anything else is a permanent refusal and is not queued. */
const retryable = (status: number) => status === 408 || status === 429 || status >= 500;
const MAX_QUEUE = 200;
const MAX_ATTEMPTS = 5;

export function memoryQueue(): QueueStorage {
  let items: QueuedRequest[] = [];
  return { load: async () => items, save: async (next) => void (items = next) };
}

export function createConnector(opts: ConnectOptions) {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const queue = opts.queue ?? memoryQueue();
  const base = opts.baseUrl.replace(/\/$/, "");
  const state = opts.state ?? memoryState();

  async function signedFetch(method: "GET" | "POST", path: string, body: string): Promise<Response> {
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const n = nonce();
    const signature = await hmac(opts.secret, [timestamp, n, method, path, await sha256(body)].join("\n"));
    return doFetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        "x-mikxx-key-id": opts.keyId,
        "x-mikxx-timestamp": timestamp,
        "x-mikxx-nonce": n,
        "x-mikxx-signature": signature,
        "user-agent": `mikxx-connect/${CONNECTOR_VERSION}`,
      },
      body: method === "GET" ? undefined : body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  }

  async function enqueue(path: string, body: string) {
    try {
    const items = await queue.load();
    if (!items.some((i) => i.path === path && i.body === body)) {
      items.push({ path, body, firstTriedAt: now().toISOString(), attempts: 1 });
    }
    // Bounded: the oldest reports are the least useful, so they go first.
    await queue.save(items.slice(-MAX_QUEUE));
    return true;
    } catch { return false; } // Storage failure must not become a website failure.
  }

  async function send(path: string, payload: Record<string, unknown>, queueOnFailure: boolean): Promise<SendResult> {
    const body = JSON.stringify(payload);
    try {
      const res = await signedFetch("POST", path, body);
      const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) return { ok: true, status: res.status, body: parsed };
      const queued = queueOnFailure && retryable(res.status) && await enqueue(path, body);
      return { ok: false, queued, status: res.status, error: String(parsed.error ?? res.statusText) };
    } catch (e) {
      const queued = queueOnFailure && await enqueue(path, body);
      return { ok: false, queued, status: null, error: e instanceof Error ? e.name : "Network error" };
    }
  }

  return {
    /** Tells mikxx.com the connector is alive. Never queued: a stale heartbeat means nothing. */
    heartbeat(info: { siteVersion?: string; reportingVersion?: string } = {}) {
      return send(
        "/api/v1/projects/heartbeat",
        { projectId: opts.projectId, connectorVersion: CONNECTOR_VERSION, reportingVersion: info.reportingVersion ?? "1", siteVersion: info.siteVersion ?? null },
        false,
      );
    },

    /** Sends one report. Same reportId twice is safe: mikxx.com stores it once. */
    report(category: string, input: ReportInput) {
      return send(`/api/v1/reports/${encodeURIComponent(category)}`, { schemaVersion: 1, projectId: opts.projectId, ...input }, true);
    },

    /** Retries everything waiting in the queue, oldest first. Keeps what still fails. */
    async flush(): Promise<{ sent: number; remaining: number; dropped: number; suspended?: number; error?: string }> {
      let items: QueuedRequest[];
      try { items = await queue.load(); }
      catch { return { sent: 0, remaining: 0, dropped: 0, error: "QUEUE_UNAVAILABLE" }; }
      const keep: QueuedRequest[] = [];
      let sent = 0;
      let dropped = 0;
      let suspended = 0;
      for (const item of items) {
        if (!Number.isSafeInteger(item.attempts) || item.attempts < 1 || item.attempts >= MAX_ATTEMPTS) { keep.push(item); suspended++; continue; }
        try {
          const res = await signedFetch("POST", item.path, item.body);
          if (res.ok) sent++;
          else if (retryable(res.status)) keep.push({ ...item, attempts: item.attempts + 1 });
          else dropped++; // Refused for good (for example, no longer authorized).
        } catch {
          keep.push({ ...item, attempts: item.attempts + 1 });
        }
      }
      try { await queue.save(keep); }
      catch { return { sent, remaining: items.length, dropped, error: "QUEUE_SAVE_FAILED" }; }
      return { sent, remaining: keep.length, dropped, ...(suspended ? { suspended } : {}) };
    },

    /** Management requests from mikxx.com, each with `verified` saying whether its signature checks out. */
    async fetchActions(): Promise<{ ok: true; actions: (IncomingAction & { verified: boolean })[] } | { ok: false; error: string }> {
      try {
        const res = await signedFetch("GET", "/api/v1/management/authorized-actions", "");
        const parsed = (await res.json().catch(() => ({}))) as { actions?: IncomingAction[]; error?: string };
        if (!res.ok) return { ok: false, error: parsed.error ?? res.statusText };
        const actions = [];
        for (const a of parsed.actions ?? []) actions.push({ ...a, verified: await verifyAction(a, opts.secret, opts.projectId, now()) });
        return { ok: true, actions };
      } catch (e) {
        return { ok: false, error: (e as Error).message || "Network error" };
      }
    },

    /** Reports what the website did with a management request. "completed" needs evidence. */
    actionResult(actionId: string, status: "accepted" | "rejected" | "completed" | "failed", detail: string, evidence?: string) {
      return send("/api/v1/management/action-results", { projectId: opts.projectId, actionId, status, detail, evidence }, true);
    },

    /**
     * Sends a progress report (category `progress`). Statuses are derived from
     * the counts by buildProgress, and the report is checked with the same
     * validator mikxx.com uses before anything leaves the website.
     *
     * Incremental: the report ID is a hash of the content, so an unchanged
     * report isn't sent again (and mikxx.com would store it once anyway).
     * lastChecked dates are left out of the hash so a re-check alone doesn't resend.
     */
    async progress(input: ProgressInput | ProgressData, opts2: { force?: boolean } = {}): Promise<SendResult | { ok: true; skipped: true; reportId: string } | { ok: false; queued: false; status: null; error: string; details: string[] }> {
      const data = "progressSchemaVersion" in input ? input : buildProgress(input);
      const checked = parseProgressReport(data);
      if (!checked.ok) return { ok: false, queued: false, status: null, error: "INVALID_PROGRESS", details: checked.errors };
      // A re-check alone isn't a change: leave every lastChecked out of the hash.
      const stable = { ...data, lastChecked: null, modules: data.modules.map((m) => ({ ...m, lastChecked: null })) };
      const reportId = `progress-${(await sha256(JSON.stringify(stable))).slice(0, 24)}`;
      if (!opts2.force && (await state.get("progress:last").catch(() => null)) === reportId) return { ok: true, skipped: true, reportId };
      const res = await send(`/api/v1/reports/progress`, { schemaVersion: 1, projectId: opts.projectId, reportId, generatedAt: now().toISOString(), data }, true);
      if (res.ok || res.queued) await state.set("progress:last", reportId).catch(() => undefined);
      return res;
    },

    /**
     * Fetches requests from mikxx.com and handles each under the website's own
     * policy: unverified, unknown, unapproved or over-budget requests are
     * refused, and nothing runs while the website is on hold. Every outcome is
     * reported back; "completed" without evidence is reported as failed.
     */
    async runActions(policy: ActionPolicy) {
      const got = await this.fetchActions();
      if (!got.ok) return { ok: false as const, error: got.error, handled: [] as { actionId: string; status: string }[] };
      const handled: { actionId: string; status: string }[] = [];
      const max = policy.maxPerRun ?? 5;
      const hold = policy.onHold ? await policy.onHold() : false;
      for (const a of got.actions) {
        let out: { status: "completed" | "failed" | "rejected"; detail: string; evidence?: string };
        const handler = policy.handlers[a.type];
        if (!a.verified) out = { status: "rejected", detail: "Signature, project or expiry check failed." };
        else if (hold) out = { status: "rejected", detail: "Website is on hold." };
        else if (!handler) out = { status: "rejected", detail: `This website doesn't accept ${a.type}.` };
        else if (handled.filter((h) => h.status !== "awaiting-approval").length >= max) continue; // Budget for this run is spent; it stays open for the next run.
        else if (policy.needsApproval?.includes(a.type) && !(policy.approved && (await policy.approved(a)))) {
          // Left open so the next run sees it again once a person has approved it locally.
          handled.push({ actionId: a.actionId, status: "awaiting-approval" });
          continue;
        }
        else {
          try {
            out = await handler(a);
            if (out.status === "completed" && !out.evidence) out = { status: "failed", detail: `${out.detail} (no evidence, so not marked completed)` };
          } catch (e) {
            out = { status: "failed", detail: e instanceof Error ? e.message.slice(0, 300) : "Handler failed." };
          }
        }
        await this.actionResult(a.actionId, out.status, out.detail, out.evidence);
        handled.push({ actionId: a.actionId, status: out.status });
      }
      return { ok: true as const, handled };
    },
  };
}

/** Checks a management request came from mikxx.com unchanged, is for this project and hasn't expired. */
export async function verifyAction(a: IncomingAction, secret: string, projectId: string, now = new Date()): Promise<boolean> {
  if (a.projectId !== projectId || a.expiresAt <= now.toISOString()) return false;
  const params = Object.keys(a.params)
    .sort()
    .map((k) => `${k}=${JSON.stringify(a.params[k])}`)
    .join("&");
  const expected = await hmac(secret, [a.actionId, a.projectId, a.type, params, a.expiresAt].join("\n"));
  if (expected.length !== a.signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ a.signature.charCodeAt(i);
  return diff === 0;
}
