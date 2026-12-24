/*
 * MIKXX Universal Integration SDK: the progress contract.
 *
 * One definition of what a website reports, shared by the SDK (which builds
 * and checks reports before sending) and by mikxx.com (which checks them
 * again before storing). Nothing here depends on Node, a framework or a
 * database, so the same file runs in a website, a cron job or mikxx.com.
 *
 * Honesty rules the validator enforces:
 * - A number nobody measured is null, never 0.
 * - FINALIZED needs evidence: a passing test run or audit, no failing tests,
 *   no blockers, and a check made after the last change. Anything less is
 *   refused, so unverified work can never show as finalized.
 * - Reports carry identifiers and aggregates only: no names, contact
 *   details, credentials, documents, medical or financial records.
 */
export const SDK_VERSION = "2.0.0";
export const PROGRESS_SCHEMA_VERSION = 1;
export const statuses = ["EMPTY", "UNDER_PROCESS", "COMPLETED", "FINALIZED"];
export const evidenceKinds = ["test", "audit", "commit", "build", "deployment", "document", "screenshot", "other"];
/* ---------- Validation ---------- */
export const ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,79}$/i;
const MAX_MODULES = 100;
const MAX_FEATURES = 500;
const MAX_TEXT = 300;
const MAX_LIST = 50;
const isDate = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const dateOrNull = (v) => v === null || isDate(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, max = MAX_TEXT) => typeof v === "string" && v.length > 0 && v.length <= max;
const obj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const metric = (v) => v === null || (typeof v === "number" && Number.isFinite(v));
/** Why a feature's status doesn't match its own facts, or an empty list. */
export function statusProblems(f) {
    const p = [];
    const { total, completed, pending } = f.tasks;
    if (f.status === "EMPTY" && completed > 0)
        p.push("EMPTY can't have completed tasks.");
    if (f.status === "UNDER_PROCESS" && pending === 0)
        p.push("UNDER_PROCESS needs at least one pending task.");
    if ((f.status === "COMPLETED" || f.status === "FINALIZED") && (total === 0 || pending > 0))
        p.push(`${f.status} needs tasks, all completed.`);
    if (f.status !== "FINALIZED" && f.finalizedAt !== null)
        p.push("finalizedAt is only for FINALIZED.");
    if (f.status === "FINALIZED") {
        if (!f.finalizedAt)
            p.push("FINALIZED needs finalizedAt.");
        if (!f.tests || f.tests.passed === 0)
            p.push("FINALIZED needs a passing test run.");
        else if (f.tests.failed > 0)
            p.push("FINALIZED can't have failing tests.");
        if (!f.evidence.some((e) => e.kind === "test" || e.kind === "audit"))
            p.push("FINALIZED needs test or audit evidence.");
        if (f.blockers.length)
            p.push("FINALIZED can't have open blockers.");
        if (!f.lastChecked)
            p.push("FINALIZED needs lastChecked.");
        else if (f.lastModified && Date.parse(f.lastChecked) < Date.parse(f.lastModified))
            p.push("FINALIZED must be checked after its last change.");
    }
    return p;
}
function featureErrors(f, at) {
    if (!obj(f))
        return [`${at} must be an object.`];
    const e = [];
    if (typeof f.featureId !== "string" || !ID_PATTERN.test(f.featureId))
        e.push(`${at}.featureId must be a short identifier.`);
    if (!text(f.label))
        e.push(`${at}.label is required (up to ${MAX_TEXT} characters).`);
    if (!statuses.includes(f.status))
        e.push(`${at}.status must be one of ${statuses.join(", ")}.`);
    const t = f.tasks;
    if (!obj(t) || !count(t.total) || !count(t.completed) || !count(t.pending))
        e.push(`${at}.tasks needs whole-number total, completed and pending.`);
    else if (t.completed + t.pending !== t.total)
        e.push(`${at}.tasks: completed + pending must equal total.`);
    if (f.pendingTaskIds !== undefined && (!Array.isArray(f.pendingTaskIds) || f.pendingTaskIds.length > 200 || !f.pendingTaskIds.every((x) => typeof x === "string" && ID_PATTERN.test(x)))) {
        e.push(`${at}.pendingTaskIds must be up to 200 identifiers.`);
    }
    for (const k of ["lastModified", "lastChecked", "finalizedAt"])
        if (!dateOrNull(f[k]))
            e.push(`${at}.${k} must be an ISO date or null.`);
    if (f.tests !== null && (!obj(f.tests) || !count(f.tests.passed) || !count(f.tests.failed) || !count(f.tests.skipped)))
        e.push(`${at}.tests needs passed, failed and skipped counts, or null.`);
    if (!Array.isArray(f.evidence) || f.evidence.length > MAX_LIST)
        e.push(`${at}.evidence must be a list (up to ${MAX_LIST}).`);
    else
        f.evidence.forEach((x, i) => {
            if (!obj(x) || !evidenceKinds.includes(x.kind) || !text(x.ref, 500) || !dateOrNull(x.at) || (x.note !== undefined && !text(x.note))) {
                e.push(`${at}.evidence[${i}] needs kind, ref and at.`);
            }
        });
    for (const k of ["blockers", "nextActions"]) {
        const list = f[k];
        if (!Array.isArray(list) || list.length > MAX_LIST || !list.every((x) => text(x)))
            e.push(`${at}.${k} must be a list of short texts.`);
    }
    if (!e.length)
        e.push(...statusProblems(f).map((m) => `${at}: ${m}`));
    return e;
}
/** Everything wrong with a progress report, or an empty list. */
export function validateProgress(data) {
    if (!obj(data))
        return ["Progress data must be an object."];
    const e = [];
    if (!text(data.sdkVersion, 20))
        e.push("sdkVersion is required.");
    const s = data.sync;
    if (!obj(s) || (s.mode !== "full" && s.mode !== "incremental") || !count(s.sequence))
        e.push("sync needs mode (full or incremental) and a sequence number.");
    else if (s.removed !== undefined) {
        if (s.mode !== "incremental" || !Array.isArray(s.removed) || s.removed.length > 1000)
            e.push("sync.removed is a list, for incremental reports only.");
        else if (!s.removed.every((r) => obj(r) && typeof r.moduleId === "string" && ID_PATTERN.test(r.moduleId) && typeof r.featureId === "string" && ID_PATTERN.test(r.featureId)))
            e.push("sync.removed entries need moduleId and featureId.");
    }
    if (!Array.isArray(data.modules) || data.modules.length > MAX_MODULES)
        e.push(`modules must be a list (up to ${MAX_MODULES}).`);
    else {
        const seen = new Set();
        data.modules.forEach((m, i) => {
            const at = `modules[${i}]`;
            if (!obj(m))
                return void e.push(`${at} must be an object.`);
            if (typeof m.moduleId !== "string" || !ID_PATTERN.test(m.moduleId))
                e.push(`${at}.moduleId must be a short identifier.`);
            else if (seen.has(m.moduleId))
                e.push(`${at}.moduleId ${m.moduleId} appears twice.`);
            else
                seen.add(m.moduleId);
            if (m.label !== undefined && !text(m.label))
                e.push(`${at}.label must be short text.`);
            if (typeof m.enabled !== "boolean")
                e.push(`${at}.enabled must be true or false.`);
            const g = m.integration;
            if (!obj(g) || typeof g.installed !== "boolean" || typeof g.verified !== "boolean" || !dateOrNull(g.verifiedAt))
                e.push(`${at}.integration needs installed, verified and verifiedAt.`);
            else {
                if (g.verified && !g.installed)
                    e.push(`${at}.integration can't be verified without being installed.`);
                if (g.verified !== (g.verifiedAt !== null))
                    e.push(`${at}.integration.verifiedAt is set exactly when verified.`);
                if (g.detail !== undefined && !text(g.detail))
                    e.push(`${at}.integration.detail must be short text.`);
            }
            if (!Array.isArray(m.features) || m.features.length > MAX_FEATURES)
                e.push(`${at}.features must be a list (up to ${MAX_FEATURES}).`);
            else {
                const ids = new Set();
                m.features.forEach((f, j) => {
                    e.push(...featureErrors(f, `${at}.features[${j}]`));
                    if (obj(f) && typeof f.featureId === "string") {
                        if (ids.has(f.featureId))
                            e.push(`${at}.features[${j}].featureId ${f.featureId} appears twice.`);
                        ids.add(f.featureId);
                    }
                });
            }
        });
    }
    const r = data.repository;
    if (r !== null && (!obj(r) || ![r.url, r.branch, r.commit].every((v) => v === null || text(v, 300)) || !dateOrNull(r.committedAt) || !(r.dirty === null || typeof r.dirty === "boolean")))
        e.push("repository needs url, branch, commit, committedAt and dirty (each may be null), or null.");
    const b = data.build;
    if (b !== null && (!obj(b) || !["passing", "failing", "unknown"].includes(b.status) || !dateOrNull(b.at)))
        e.push("build needs status (passing, failing, unknown) and at, or null.");
    const d = data.deployment;
    if (d !== null && (!obj(d) || !["live", "staging", "not-deployed", "failed", "unknown"].includes(d.status) || !dateOrNull(d.at) || !(d.environment === null || text(d.environment, 40)) || !(d.version === null || text(d.version, 80))))
        e.push("deployment needs status, environment, at and version, or null.");
    if (!Array.isArray(data.tests) || data.tests.length > MAX_LIST || !data.tests.every((t) => obj(t) && text(t.suite, 120) && count(t.passed) && count(t.failed) && count(t.skipped) && dateOrNull(t.ranAt)))
        e.push(`tests must be a list (up to ${MAX_LIST}) of suite, passed, failed, skipped and ranAt.`);
    if (!Array.isArray(data.errors) || data.errors.length > MAX_LIST || !data.errors.every((x) => obj(x) && text(x.code, 80) && text(x.summary) && dateOrNull(x.at) && count(x.count)))
        e.push(`errors must be a list (up to ${MAX_LIST}) of code, summary, at and count.`);
    if (!Array.isArray(data.costs) || data.costs.length > MAX_LIST || !data.costs.every((c) => obj(c) && text(c.category, 80) && /^[A-Z]{3}$/.test(String(c.currency)) && text(c.period, 40) && (c.amount === null || (typeof c.amount === "number" && c.amount >= 0 && Number.isFinite(c.amount))) && text(c.source, 120)))
        e.push("costs entries need category, a 3-letter currency, period, amount (null if unmeasured) and source.");
    for (const k of ["usage", "kpis"]) {
        const m = data[k];
        if (!obj(m) || Object.keys(m).length > 100 || !Object.entries(m).every(([key, v]) => ID_PATTERN.test(key) && metric(v)))
            e.push(`${k} must map short names to numbers or null.`);
    }
    return e;
}
