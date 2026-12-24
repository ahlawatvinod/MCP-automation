/*
 * Node helpers for the SDK: files for the sync state and offline queue,
 * repository facts from git, and test results from common runners. Only
 * node: built-ins; nothing here is needed in an edge or browser runtime.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileQueue } from "../mikxx-connect/file-queue.js";
import { emptySyncState } from "./progress.js";
import { createMikxx, settingsFromEnv } from "./index.js";
export { fileQueue };
export function fileState(path) {
    return {
        async load() {
            try {
                const s = JSON.parse(await readFile(path, "utf8"));
                return s && typeof s.sequence === "number" && s.hashes ? s : emptySyncState();
            }
            catch {
                return emptySyncState();
            }
        },
        async save(state) {
            await mkdir(dirname(path), { recursive: true });
            const tmp = `${path}.${process.pid}.tmp`;
            await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
            await rename(tmp, path);
        },
    };
}
const git = (cwd, ...args) => {
    try {
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
    }
    catch {
        return null;
    }
};
/** Branch, commit and whether the working tree has uncommitted changes. Credentials in a remote URL are removed. */
export function gitInfo(cwd) {
    const url = git(cwd, "config", "--get", "remote.origin.url");
    const status = git(cwd, "status", "--porcelain");
    const inRepo = git(cwd, "rev-parse", "--is-inside-work-tree") === "true";
    return {
        url: url ? url.replace(/\/\/[^@/]+@/, "//").replace(/\.git$/, "") : null,
        branch: git(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
        commit: git(cwd, "rev-parse", "HEAD"),
        committedAt: git(cwd, "log", "-1", "--format=%cI"),
        dirty: inRepo ? status !== null : null,
    };
}
export async function readJson(path) {
    try {
        return JSON.parse(await readFile(path, "utf8"));
    }
    catch {
        return null;
    }
}
/**
 * A test run from a Vitest or Jest JSON report (`--reporter=json`), or null
 * when the file is missing or unreadable. Never invents counts.
 */
export async function testRunFromJson(path, suite) {
    const r = await readJson(path);
    if (!r || typeof r.numPassedTests !== "number")
        return null;
    const start = typeof r.startTime === "number" ? new Date(r.startTime).toISOString() : null;
    return {
        suite,
        passed: r.numPassedTests,
        failed: Number(r.numFailedTests ?? 0),
        skipped: Number(r.numPendingTests ?? 0) + Number(r.numTodoTests ?? 0),
        ranAt: start,
    };
}
/**
 * Runs one sync from a CLI or cron job: heartbeat, queue retry, progress.
 * Prints one line per step and resolves; it never exits non-zero because
 * mikxx.com is unreachable or the website isn't registered yet.
 */
export async function runSync(collect, options) {
    const lines = [];
    const current = await collect();
    if (options.dryRun) {
        lines.push(JSON.stringify(current, null, 2));
        return lines;
    }
    const { settings, missing } = settingsFromEnv(options.env);
    if (!settings) {
        lines.push(`MIKXX not configured (missing ${missing.join(", ")}). Collected ${current.modules.length} modules; nothing sent.`);
        return lines;
    }
    const mikxx = createMikxx({
        ...settings,
        queue: fileQueue(`${options.dataDir}/mikxx-queue.json`),
        state: fileState(`${options.dataDir}/mikxx-sync-state.json`),
        siteVersion: options.siteVersion,
        ...options.extra,
    });
    const r = await mikxx.sync(current);
    lines.push(`heartbeat: ${r.heartbeat.ok ? "ok" : `failed (${r.heartbeat.error})`}`);
    lines.push(`queue: ${r.flushed.sent} sent, ${r.flushed.remaining} waiting, ${r.flushed.dropped} dropped`);
    const p = r.progress;
    if ("skipped" in p)
        lines.push("progress: unchanged, nothing sent");
    else if ("invalid" in p)
        lines.push(`progress: not sent, invalid: ${p.invalid.slice(0, 5).join(" ")}`);
    else if (p.ok)
        lines.push(`progress: ${r.mode} report accepted (${p.status})`);
    else
        lines.push(`progress: ${p.queued ? "queued" : "refused"} (${p.status ?? "network"}: ${p.error})`);
    return lines;
}
