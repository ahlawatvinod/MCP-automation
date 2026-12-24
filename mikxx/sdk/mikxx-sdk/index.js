/*
 * MIKXX Universal Integration SDK 2.0.
 *
 * Build once, integrate everywhere, manage centrally. A website vendors this
 * folder (with ../mikxx-connect), describes its progress with the typed
 * contract, and calls sync() from a cron job or its server. mikxx.com is
 * the one place that stores, compares and shows it.
 *
 * What the SDK keeps true:
 * - The website stays independent: no SDK call throws because mikxx.com is
 *   down, and nothing here reads the website's database. The website hands
 *   the SDK aggregates; it decides what to share.
 * - Every request is signed (HMAC-SHA256, timestamp, nonce); the secret
 *   stays in the website's server environment and is never sent.
 * - Reports are idempotent (reportId), retried from an offline queue, and
 *   sent incrementally after the first full report.
 * - Management requests from mikxx.com are only requests: each is checked
 *   (signature, project, expiry), must be on this website's own allow
 *   list, and is run by a handler the website wrote, or refused.
 */
import { createConnector } from "../mikxx-connect/index.js";
import { SDK_VERSION, validateProgress } from "./contracts.js";
import { emptySyncState, planSync } from "./progress.js";
export * from "./contracts.js";
export * from "./modules.js";
export * from "./progress.js";
export { verifyAction, memoryQueue, CONNECTOR_VERSION } from "../mikxx-connect/index.js";
export function memoryState() {
    let s = emptySyncState();
    return { load: async () => s, save: async (n) => void (s = n) };
}
/** Settings from the website's server environment, or which ones are missing. */
export function settingsFromEnv(env = globalThis.process?.env ?? {}) {
    const names = ["MIKXX_CONNECT_URL", "MIKXX_PROJECT_ID", "MIKXX_CONNECT_KEY_ID", "MIKXX_CONNECT_SECRET"];
    const missing = names.filter((n) => !env[n]?.trim());
    if (missing.length)
        return { settings: null, missing };
    return {
        settings: { baseUrl: env.MIKXX_CONNECT_URL.trim(), projectId: env.MIKXX_PROJECT_ID.trim(), keyId: env.MIKXX_CONNECT_KEY_ID.trim(), secret: env.MIKXX_CONNECT_SECRET.trim() },
        missing: [],
    };
}
export function createMikxx(opts) {
    const connector = createConnector(opts);
    const state = opts.state ?? memoryState();
    const now = opts.now ?? (() => new Date());
    /** Sends what changed (or everything, when a full report is due). */
    async function reportProgress(current) {
        let prev;
        try {
            prev = await state.load();
        }
        catch {
            prev = emptySyncState();
        }
        const at = now();
        const plan = planSync(current, prev, at, opts.fullEveryMs);
        if (!plan)
            return { result: { ok: true, skipped: "unchanged" }, mode: null };
        const invalid = validateProgress(plan.data);
        if (invalid.length)
            return { result: { ok: false, invalid }, mode: plan.data.sync.mode };
        const result = await connector.report("progress", {
            reportId: `progress-${plan.data.sync.sequence}-${at.getTime()}`,
            generatedAt: at.toISOString(),
            data: plan.data,
        });
        // Accepted or safely queued: remember it, so the next sync sends only what changes after this.
        if (result.ok || result.queued)
            await state.save(plan.commit).catch(() => { });
        return { result, mode: plan.data.sync.mode };
    }
    return {
        connector,
        heartbeat: () => connector.heartbeat({ siteVersion: opts.siteVersion, reportingVersion: `sdk-${SDK_VERSION}` }),
        report: connector.report,
        batch: connector.batch,
        flush: connector.flush,
        reportProgress,
        /** One complete sync: heartbeat, retry the queue, then progress. Never throws. */
        async sync(current) {
            const heartbeat = await connector.heartbeat({ siteVersion: opts.siteVersion, reportingVersion: `sdk-${SDK_VERSION}` });
            const f = await connector.flush();
            const { result, mode } = await reportProgress(current);
            return { heartbeat, flushed: { sent: f.sent, remaining: f.remaining, dropped: f.dropped }, progress: result, mode };
        },
        /**
         * Fetches requests from mikxx.com and answers each one. A request runs
         * only if its signature checks out, its type is in `allow` and a handler
         * exists; everything else is refused with the reason.
         */
        async runActions(handlers, allow = Object.keys(handlers)) {
            const fetched = await connector.fetchActions();
            if (!fetched.ok)
                return { ok: false, error: fetched.error, outcomes: [] };
            const outcomes = [];
            for (const a of fetched.actions) {
                let outcome;
                if (!a.verified)
                    outcome = { status: "rejected", detail: "Signature, project or expiry check failed on the website." };
                else if (!allow.includes(a.type) || !handlers[a.type])
                    outcome = { status: "rejected", detail: `This website doesn't accept ${a.type} requests.` };
                else {
                    try {
                        outcome = await handlers[a.type](a.params, a);
                    }
                    catch (e) {
                        outcome = { status: "failed", detail: `Handler error: ${e.name}` };
                    }
                    if (outcome.status === "completed" && !outcome.evidence)
                        outcome = { status: "accepted", detail: `${outcome.detail} (no evidence yet, so not marked completed)` };
                }
                await connector.actionResult(a.actionId, outcome.status, outcome.detail.slice(0, 2000), outcome.evidence);
                outcomes.push({ actionId: a.actionId, type: a.type, outcome });
            }
            return { ok: true, outcomes };
        },
    };
}
/* ---------- Optional "requests waiting" ping from mikxx.com ---------- */
const enc = new TextEncoder();
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
/**
 * Checks a ping mikxx.com sent to this website (only if the Super Admin
 * set a ping URL for the project). The ping carries no instructions: on a
 * valid one, the website calls runActions() to fetch and check requests
 * itself, exactly as it does on its schedule.
 */
export async function verifyPing(headers, path, body, secret, now = new Date(), maxSkewS = 300) {
    const ts = headers.get("x-mikxx-timestamp");
    const nonce = headers.get("x-mikxx-nonce");
    const sig = headers.get("x-mikxx-signature");
    if (!ts || !nonce || !sig || !/^\d{10}$/.test(ts) || Math.abs(now.getTime() / 1000 - Number(ts)) > maxSkewS)
        return false;
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const bodyHash = hex(await crypto.subtle.digest("SHA-256", enc.encode(body)));
    const expected = hex(await crypto.subtle.sign("HMAC", key, enc.encode([ts, nonce, "POST", path, bodyHash].join("\n"))));
    if (expected.length !== sig.length)
        return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++)
        diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
    return diff === 0;
}
