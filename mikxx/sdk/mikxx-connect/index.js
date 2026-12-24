/*
 * MIKXX Connect 1.2: reports a website's status to mikxx.com.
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
export const CONNECTOR_VERSION = "1.2.0";
const enc = new TextEncoder();
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(secret, msg) {
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
const nonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/[+/=]/g, (c) => (c === "+" ? "-" : c === "/" ? "_" : ""));
/** Responses worth retrying later. Anything else is a permanent refusal and is not queued. */
const retryable = (status) => status === 408 || status === 429 || status >= 500;
const MAX_QUEUE = 200;
const MAX_ATTEMPTS = 5;
export function memoryQueue() {
    let items = [];
    return { load: async () => items, save: async (next) => void (items = next) };
}
export function createConnector(opts) {
    const doFetch = opts.fetch ?? fetch;
    const now = opts.now ?? (() => new Date());
    const queue = opts.queue ?? memoryQueue();
    const base = opts.baseUrl.replace(/\/$/, "");
    async function signedFetch(method, path, body) {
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
    async function enqueue(path, body) {
        try {
            const items = await queue.load();
            if (!items.some((i) => i.path === path && i.body === body)) {
                items.push({ path, body, firstTriedAt: now().toISOString(), attempts: 1 });
            }
            // Bounded: the oldest reports are the least useful, so they go first.
            await queue.save(items.slice(-MAX_QUEUE));
            return true;
        }
        catch {
            return false;
        } // Storage failure must not become a website failure.
    }
    async function send(path, payload, queueOnFailure) {
        const body = JSON.stringify(payload);
        try {
            const res = await signedFetch("POST", path, body);
            const parsed = (await res.json().catch(() => ({})));
            if (res.ok)
                return { ok: true, status: res.status, body: parsed };
            const queued = queueOnFailure && retryable(res.status) && await enqueue(path, body);
            return { ok: false, queued, status: res.status, error: String(parsed.error ?? res.statusText) };
        }
        catch (e) {
            const queued = queueOnFailure && await enqueue(path, body);
            return { ok: false, queued, status: null, error: e instanceof Error ? e.name : "Network error" };
        }
    }
    return {
        /** Tells mikxx.com the connector is alive. Never queued: a stale heartbeat means nothing. */
        heartbeat(info = {}) {
            return send("/api/v1/projects/heartbeat", { projectId: opts.projectId, connectorVersion: CONNECTOR_VERSION, reportingVersion: info.reportingVersion ?? "1", siteVersion: info.siteVersion ?? null }, false);
        },
        /** Sends one report. Same reportId twice is safe: mikxx.com stores it once. */
        report(category, input) {
            return send(`/api/v1/reports/${encodeURIComponent(category)}`, { schemaVersion: 1, projectId: opts.projectId, ...input }, true);
        },
        /**
         * Sends up to 25 reports in one signed request. Each is checked and stored
         * on its own (same rules and idempotency as report()); the answer lists
         * every result. Queued as one request if mikxx.com can't be reached.
         */
        batch(reports) {
            return send("/api/v1/reports/batch", { projectId: opts.projectId, reports: reports.map((r) => ({ schemaVersion: 1, ...r })) }, true);
        },
        /** Retries everything waiting in the queue, oldest first. Keeps what still fails. */
        async flush() {
            let items;
            try {
                items = await queue.load();
            }
            catch {
                return { sent: 0, remaining: 0, dropped: 0, error: "QUEUE_UNAVAILABLE" };
            }
            const keep = [];
            let sent = 0;
            let dropped = 0;
            let suspended = 0;
            for (const item of items) {
                if (!Number.isSafeInteger(item.attempts) || item.attempts < 1 || item.attempts >= MAX_ATTEMPTS) {
                    keep.push(item);
                    suspended++;
                    continue;
                }
                try {
                    const res = await signedFetch("POST", item.path, item.body);
                    if (res.ok)
                        sent++;
                    else if (retryable(res.status))
                        keep.push({ ...item, attempts: item.attempts + 1 });
                    else
                        dropped++; // Refused for good (for example, no longer authorized).
                }
                catch {
                    keep.push({ ...item, attempts: item.attempts + 1 });
                }
            }
            try {
                await queue.save(keep);
            }
            catch {
                return { sent, remaining: items.length, dropped, error: "QUEUE_SAVE_FAILED" };
            }
            return { sent, remaining: keep.length, dropped, ...(suspended ? { suspended } : {}) };
        },
        /** Management requests from mikxx.com, each with `verified` saying whether its signature checks out. */
        async fetchActions() {
            try {
                const res = await signedFetch("GET", "/api/v1/management/authorized-actions", "");
                const parsed = (await res.json().catch(() => ({})));
                if (!res.ok)
                    return { ok: false, error: parsed.error ?? res.statusText };
                const actions = [];
                for (const a of parsed.actions ?? [])
                    actions.push({ ...a, verified: await verifyAction(a, opts.secret, opts.projectId, now()) });
                return { ok: true, actions };
            }
            catch (e) {
                return { ok: false, error: e.message || "Network error" };
            }
        },
        /** Reports what the website did with a management request. "completed" needs evidence. */
        actionResult(actionId, status, detail, evidence) {
            return send("/api/v1/management/action-results", { projectId: opts.projectId, actionId, status, detail, evidence }, true);
        },
    };
}
/** Checks a management request came from mikxx.com unchanged, is for this project and hasn't expired. */
export async function verifyAction(a, secret, projectId, now = new Date()) {
    if (a.projectId !== projectId || a.expiresAt <= now.toISOString())
        return false;
    const params = Object.keys(a.params)
        .sort()
        .map((k) => `${k}=${JSON.stringify(a.params[k])}`)
        .join("&");
    const expected = await hmac(secret, [a.actionId, a.projectId, a.type, params, a.expiresAt].join("\n"));
    if (expected.length !== a.signature.length)
        return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++)
        diff |= expected.charCodeAt(i) ^ a.signature.charCodeAt(i);
    return diff === 0;
}
