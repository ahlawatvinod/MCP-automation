/*
 * MIKXX Universal SDK 2.0 collector for the MIKXX Universal MCP Automation Platform
 * (`npm run mikxx:check`, `npm run mikxx:sync`). It reports this platform's own build progress only;
 * no automation runs from here, and no brand, contact or message data is read.
 *
 * Sources, read at run time (all written by the repo's own scripts):
 *   - reports/readiness.json (`npm run readiness`): one feature per readiness phase; each scored item
 *     (build, tests, check, live verification, owner sign-off) is one task, completed when `ok` is true.
 *     Test counts come from the phase's test items ("tests/...test.ts: 7/7").
 *     A phase is passed as finalized only when readiness marks it `launch_ready`; feature() still
 *     downgrades it unless it has passing tests and test evidence.
 *   - reports/test-results.json (`vitest --reporter=json`): the test run.
 *   - reports/checks.json (`npm run check`): build status (typecheck, image and dashboard builds).
 * Deployment is not reported: the staging smoke file is a rehearsal and docs/DECISIONS-PENDING.md says the
 * staging DNS records do not exist yet.
 */

const READINESS = "reports/readiness.json";
const TESTS = "reports/test-results.json";
const CHECKS = "reports/checks.json";

// Readiness phase number -> MIKXX module.
const PHASE_MODULE = {
  1: "tooling", 13: "tooling", 17: "tooling", 19: "tooling", 20: "tooling", 24: "tooling",
  2: "social", 3: "social", 4: "social", 10: "social", 21: "social", 22: "social",
  5: "ai-automation", 6: "ai-automation", 7: "ai-automation", 16: "ai-automation", 18: "ai-automation", 23: "ai-automation",
  8: "sales-marketing", 9: "sales-marketing",
  11: "ad-creatives",
  12: "crm",
  14: "security-performance",
  15: "qa",
};
const MODULES = ["ai-automation", "social", "ad-creatives", "sales-marketing", "crm", "tooling", "security-performance", "qa"];

const slug = (s) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
const short = (s) => String(s).slice(0, 300);

function phaseTests(items) {
  let passed = 0, failed = 0, found = false;
  for (const i of items) {
    if (i.type !== "tests") continue;
    const m = /:\s*(\d+)\s*\/\s*(\d+)/.exec(String(i.note ?? ""));
    if (!m) continue;
    found = true;
    passed += Number(m[1]);
    failed += Math.max(0, Number(m[2]) - Number(m[1]));
  }
  return found ? { passed, failed, skipped: 0 } : null;
}

function phaseEvidence(items, at) {
  const ev = [{ kind: "document", ref: READINESS, at }];
  for (const i of items) {
    const ref = String(i.note ?? "").split(":")[0].trim();
    if (i.ok && i.type === "tests" && ref.startsWith("tests/")) ev.push({ kind: "test", ref, at });
    else if (i.ok && i.type === "build" && /^[\w./-]+$/.test(ref)) ev.push({ kind: "build", ref, at });
  }
  return ev.slice(0, 50);
}

function buildState(checks) {
  if (!checks || typeof checks !== "object") return null;
  const keys = ["typecheck", "docker_build", "dashboard_build"].filter((k) => checks[k] && typeof checks[k].ok === "boolean");
  if (!keys.length) return null;
  const ats = keys.map((k) => checks[k].at).filter((a) => typeof a === "string" && !Number.isNaN(Date.parse(a))).sort();
  return {
    status: keys.every((k) => checks[k].ok) ? "passing" : "failing",
    at: ats.at(-1) ?? null,
    detail: `${CHECKS}: ${keys.map((k) => `${k} ${checks[k].ok ? "ok" : "failed"}`).join(", ")}`,
  };
}

export default async function collect(sdk) {
  const { feature, gitInfo, readJson, testRunFromJson } = sdk;
  const readiness = await readJson(READINESS);
  const phases = Array.isArray(readiness?.phases) ? readiness.phases : [];
  const at = typeof readiness?.generated_at === "string" ? readiness.generated_at : null;
  const now = new Date().toISOString();

  const byModule = new Map();
  for (const p of phases) {
    if (!p || !Number.isInteger(p.phase) || !Array.isArray(p.items)) continue;
    const moduleId = PHASE_MODULE[p.phase] ?? "tooling";
    const done = p.items.filter((i) => i.ok === true).length;
    const open = p.items.filter((i) => i.ok !== true);
    const f = feature({
      featureId: `phase-${p.phase}-${slug(String(p.name ?? ""))}`.replace(/-$/, ""),
      label: short(`Phase ${p.phase}: ${p.name}`),
      tasks: { total: p.items.length, completed: done },
      lastModified: at,
      lastChecked: at,
      finalizedAt: p.launch_ready === true ? at : null,
      tests: phaseTests(p.items),
      evidence: phaseEvidence(p.items, at),
      nextActions: open.slice(0, 50).map((i) => short(`${i.type}: ${i.label}${i.note ? ` (${i.note})` : ""}`)),
    });
    if (!byModule.has(moduleId)) byModule.set(moduleId, []);
    byModule.get(moduleId).push(f);
  }

  const modules = [...new Set([...MODULES, ...byModule.keys()])].map((moduleId) => {
    const features = byModule.get(moduleId) ?? [];
    const verified = features.length > 0;
    return {
      moduleId,
      enabled: true,
      integration: {
        installed: true,
        verified,
        verifiedAt: verified ? now : null,
        detail: verified ? `Parsed from ${READINESS}` : `${READINESS} missing or has no phase for this module`,
      },
      features,
    };
  });

  const run = await testRunFromJson(TESTS, "vitest (unit + integration)");
  return {
    modules,
    repository: gitInfo(),
    build: buildState(await readJson(CHECKS)),
    deployment: null,
    tests: run ? [{ ...run, command: "npm test" }] : [],
    errors: [],
    costs: [],
    usage: {},
    kpis: {},
  };
}
