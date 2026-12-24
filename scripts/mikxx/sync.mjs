// Reports this project's progress to MIKXX (mikxx.com, Console > Progress Overview) through the pinned MIKXX Connect SDK.
//   node scripts/mikxx/sync.mjs [--dry-run]
// collect.mjs reads the project's own records; this file turns them into the SDK's ProgressInput. The same file is used in
// every project: only collect.mjs differs. Nothing is claimed FINALIZED: no project here records a sign-off per module.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import collect from "./collect.mjs";
import { git, repository, root, send, taskId } from "./send.mjs";

// collect.mjs's short module names -> the SDK's module ids. Any other id is sent as it is.
const MODULE = {
  "web-dev": "website-development", qa: "testing-qa", mobile: "mobile-apps", "ad-creatives": "ads-media", social: "social-media", cms: "content",
  crm: "crm-leads", legal: "legal-compliance", finance: "finance-accounting", billing: "billing-payments", tooling: "dev-tooling",
};
const BUILD = { passing: "passed", failing: "failed" };
const NO_RECORD = "No machine-readable progress record for this module yet, so no tasks are counted";

const uniq = (list) => [...new Set(list.filter(Boolean))];
const latest = (dates) => uniq(dates).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
const oldest = (dates) => uniq(dates).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

function sumTests(runs) {
  const list = runs.filter(Boolean);
  if (!list.length) return null;
  const sum = (k) => list.reduce((a, t) => a + t[k], 0);
  // Several runs added together are only as fresh as the oldest one; an undated run leaves the date unknown.
  return { passed: sum("passed"), failed: sum("failed"), skipped: sum("skipped"), ranAt: list.every((t) => t.ranAt) ? oldest(list.map((t) => t.ranAt)) : null };
}

/** What collect() returned -> ProgressInput. */
export function toInput(c, repo) {
  return {
    modules: c.modules.map((m) => ({
      id: MODULE[m.moduleId] ?? m.moduleId,
      enabled: m.enabled,
      features: m.features.map((f) => {
        const { total, completed } = f.tasks;
        if (!(Number.isSafeInteger(total) && Number.isSafeInteger(completed) && completed >= 0 && completed <= total)) throw new Error(`${m.moduleId}/${f.featureId}: impossible task counts ${completed}/${total}`);
        return { id: taskId(f.featureId), total, completed };
      }),
      pendingTaskIds: uniq(m.features.flatMap((f) => f.pendingTaskIds ?? []).map(taskId)).slice(0, 200),
      lastModified: latest(m.features.map((f) => f.lastModified)),
      ...(latest(m.features.map((f) => f.lastChecked)) ? { lastChecked: latest(m.features.map((f) => f.lastChecked)) } : {}),
      tests: sumTests(m.features.map((f) => f.tests)),
      evidence: uniq(m.features.flatMap((f) => (f.evidence ?? []).map((e) => e.ref))),
      blockers: uniq(m.features.flatMap((f) => f.blockers ?? [])),
      nextActions: m.features.length ? uniq(m.features.flatMap((f) => f.nextActions ?? [])) : [NO_RECORD],
    })),
    tests: sumTests(c.tests),
    repository: repo,
    build: c.build ? { status: BUILD[c.build.status] ?? "unknown", at: c.build.at } : undefined,
    errors: c.errors.map((e) => `${e.code}: ${e.summary}${e.count > 1 ? ` (${e.count})` : ""}`),
    kpis: c.kpis,
  };
}

export async function buildInput() {
  const readJson = async (p) => {
    try {
      return JSON.parse(await readFile(path.join(root, p), "utf8"));
    } catch {
      return null;
    }
  };
  const remote = git("config", "--get", "remote.origin.url");
  const url = remote && /^https:/.test(remote) ? remote.replace(/\/\/[^@/]+@/, "//").replace(/\.git$/, "") : null;
  const repo = repository(url);
  return toInput(
    await collect({
      cwd: root,
      feature: (f) => f,
      gitInfo: () => repo,
      readJson,
      /** A Vitest or Jest JSON report, or null when there is none. */
      async testRunFromJson(p, suite) {
        const r = await readJson(p);
        if (typeof r?.numPassedTests !== "number") return null;
        return { suite, passed: r.numPassedTests, failed: r.numFailedTests ?? 0, skipped: (r.numPendingTests ?? 0) + (r.numTodoTests ?? 0), ranAt: r.startTime ? new Date(r.startTime).toISOString() : null };
      },
    }),
    repo,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = send(await buildInput(), { dryRun: process.argv.includes("--dry-run") });
}
