import { PROGRESS_SCHEMA_VERSION, SDK_VERSION, statusProblems, } from "./contracts.js";
/**
 * A feature with its status worked out from its facts. Asking for FINALIZED
 * without the evidence gives COMPLETED, with the missing proof listed as
 * next actions, so a website can't send an unverified finalization.
 */
export function feature(input) {
    const completed = Math.max(0, Math.floor(input.tasks.completed));
    const total = Math.max(completed, Math.floor(input.tasks.total));
    const tasks = { total, completed, pending: total - completed };
    const base = {
        featureId: input.featureId,
        label: input.label,
        status: "EMPTY",
        tasks,
        ...(input.pendingTaskIds?.length ? { pendingTaskIds: input.pendingTaskIds.slice(0, 200) } : {}),
        lastModified: input.lastModified ?? null,
        lastChecked: input.lastChecked ?? null,
        finalizedAt: null,
        tests: input.tests ?? null,
        evidence: input.evidence ?? [],
        blockers: input.blockers ?? [],
        nextActions: [...(input.nextActions ?? [])],
    };
    const status = completed === 0 ? "EMPTY" : tasks.pending > 0 ? "UNDER_PROCESS" : "COMPLETED";
    if (status === "COMPLETED" && input.finalizedAt) {
        const candidate = { ...base, status: "FINALIZED", finalizedAt: input.finalizedAt };
        const missing = statusProblems(candidate);
        if (!missing.length)
            return candidate;
        base.nextActions.push(...missing.map((m) => `To finalize: ${m}`).slice(0, 5));
    }
    return { ...base, status };
}
const latest = (values) => values.filter((v) => !!v).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
export function summarizeProgress(p) {
    const enabled = p.modules.filter((m) => m.enabled);
    const features = enabled.flatMap((m) => m.features);
    const byStatus = { EMPTY: 0, UNDER_PROCESS: 0, COMPLETED: 0, FINALIZED: 0 };
    for (const f of features)
        byStatus[f.status]++;
    const tasks = features.reduce((a, f) => ({ total: a.total + f.tasks.total, completed: a.completed + f.tasks.completed, pending: a.pending + f.tasks.pending }), { total: 0, completed: 0, pending: 0 });
    const tests = p.tests.reduce((a, t) => ({ passed: a.passed + t.passed, failed: a.failed + t.failed, skipped: a.skipped + t.skipped, runs: a.runs + 1 }), { passed: 0, failed: 0, skipped: 0, runs: 0 });
    return {
        modules: {
            enabled: enabled.length,
            connected: enabled.filter((m) => m.integration.verified).length,
            pending: enabled.filter((m) => !m.integration.verified).length,
            installedNotVerified: enabled.filter((m) => m.integration.installed && !m.integration.verified).length,
        },
        features: { ...byStatus, total: features.length },
        tasks,
        tests,
        blockers: features.reduce((a, f) => a + f.blockers.length, 0),
        lastChecked: latest(features.map((f) => f.lastChecked)),
        lastModified: latest(features.map((f) => f.lastModified)),
        lastFinalized: latest(features.map((f) => f.finalizedAt)),
    };
}
/* ---------- Incremental sync ---------- */
/** A stable fingerprint of a value: same content, same string, whatever the key order. */
export function fingerprint(value) {
    const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
    const s = JSON.stringify(canon(value));
    // FNV-1a, 2 x 32 bits: enough to notice a change, not a security measure.
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ s.charCodeAt(i), 0x811c9dc5) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}
export const emptySyncState = () => ({ sequence: 0, lastFullAt: null, hashes: {} });
const keyOf = (moduleId, featureId) => `${moduleId}/${featureId}`;
const moduleKey = (moduleId) => `${moduleId}/`;
/**
 * What to send this time: everything when a full report is due (first run,
 * or older than fullEveryMs), otherwise only modules and features whose
 * content changed. Returns null when nothing changed. Call commit() after
 * the report is accepted (or queued) to remember what was sent.
 */
export function planSync(current, state, now, fullEveryMs = 24 * 60 * 60 * 1000) {
    const hashes = {};
    for (const m of current.modules) {
        const { features, ...head } = m;
        // Re-verifying stamps a new verifiedAt each run; that alone isn't a change (the daily full report refreshes it).
        hashes[moduleKey(m.moduleId)] = fingerprint({ ...head, integration: { ...head.integration, verifiedAt: head.integration.verifiedAt ? "set" : null } });
        for (const f of features)
            hashes[keyOf(m.moduleId, f.featureId)] = fingerprint(f);
    }
    const rest = { repository: current.repository, build: current.build, deployment: current.deployment, tests: current.tests, errors: current.errors, costs: current.costs, usage: current.usage, kpis: current.kpis };
    hashes["@"] = fingerprint(rest);
    const sequence = state.sequence + 1;
    const full = !state.lastFullAt || now.getTime() - Date.parse(state.lastFullAt) >= fullEveryMs;
    if (full) {
        return {
            data: { sdkVersion: SDK_VERSION, sync: { mode: "full", sequence }, ...current },
            commit: { sequence, lastFullAt: now.toISOString(), hashes },
        };
    }
    const modules = [];
    for (const m of current.modules) {
        const changed = m.features.filter((f) => state.hashes[keyOf(m.moduleId, f.featureId)] !== hashes[keyOf(m.moduleId, f.featureId)]);
        if (changed.length || state.hashes[moduleKey(m.moduleId)] !== hashes[moduleKey(m.moduleId)])
            modules.push({ ...m, features: changed });
    }
    const removed = Object.keys(state.hashes)
        .filter((k) => k !== "@" && !k.endsWith("/") && !(k in hashes))
        .map((k) => {
        const [moduleId, featureId] = k.split("/");
        return { moduleId, featureId };
    });
    if (!modules.length && !removed.length && state.hashes["@"] === hashes["@"])
        return null;
    return {
        data: { sdkVersion: SDK_VERSION, sync: { mode: "incremental", sequence, ...(removed.length ? { removed } : {}) }, modules, ...rest },
        commit: { sequence, lastFullAt: state.lastFullAt, hashes },
    };
}
/**
 * The current state from a website's progress reports: the newest full
 * report, with every later incremental applied in order. Reports from
 * before `asOf` only, when given (for "yesterday" views).
 */
export function foldProgress(reports, asOf) {
    const ordered = reports
        .filter((r) => !asOf || Date.parse(r.generatedAt) < asOf.getTime())
        // Time first: a website that loses its sync state starts again at sequence 1 with a full report.
        .sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt) || a.data.sync.sequence - b.data.sync.sequence || a.receivedAt.localeCompare(b.receivedAt));
    let start = -1;
    for (let i = ordered.length - 1; i >= 0; i--)
        if (ordered[i].data.sync.mode === "full") {
            start = i;
            break;
        }
    if (start === -1)
        return null;
    const base = structuredClone(ordered[start].data);
    for (const r of ordered.slice(start + 1)) {
        const d = r.data;
        if (d.sync.mode === "full")
            continue; // Can't happen after the newest full, kept for safety.
        for (const m of d.modules) {
            const target = base.modules.find((x) => x.moduleId === m.moduleId);
            if (!target) {
                base.modules.push(structuredClone(m));
                continue;
            }
            const { features, ...head } = m;
            Object.assign(target, structuredClone(head));
            for (const f of features) {
                const i = target.features.findIndex((x) => x.featureId === f.featureId);
                if (i === -1)
                    target.features.push(structuredClone(f));
                else
                    target.features[i] = structuredClone(f);
            }
        }
        for (const gone of d.sync.removed ?? []) {
            const target = base.modules.find((x) => x.moduleId === gone.moduleId);
            if (target)
                target.features = target.features.filter((f) => f.featureId !== gone.featureId);
        }
        Object.assign(base, { repository: d.repository, build: d.build, deployment: d.deployment, tests: d.tests, errors: d.errors, costs: d.costs, usage: d.usage, kpis: d.kpis, sdkVersion: d.sdkVersion, sync: d.sync });
    }
    return { ...base, asOf: ordered.at(-1).generatedAt };
}
export { PROGRESS_SCHEMA_VERSION };
