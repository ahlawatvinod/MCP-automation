/**
 * Per-workflow status, from evidence only:
 *  - implementation: the workflow has an executable definition in the engine (workflows/engine)
 *  - automated test: its outcome in tests/integration/workflow-coverage.test.ts, run with valid
 *    sample input against the real API and Postgres (reports/workflow-engine-results.json,
 *    written when MIKXX_WRITE_REPORTS=1)
 *  - live verification: the real integration checks for every provider the workflow uses passed
 *    in reports/integration-verification.json (scripts/verify-integrations.ts against authorized
 *    credentials). A skipped or failed check never counts. Internal-only workflows need none.
 * Writes reports/workflow-status.json and docs/WORKFLOW-STATUS.md.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MX_DEFS } from "../workflows/engine/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = <T>(p: string, fallback: T): T => (existsSync(join(root, p)) ? (JSON.parse(readFileSync(join(root, p), "utf8")) as T) : fallback);

interface CatalogEntry { id: string; name: string; phase: number; category: string; integrations: string[]; requires_approval?: boolean; approval_actions?: string[]; trigger?: { type?: string } }
interface EngineResult { id: string; status: string; code: string | null; message: string | null }
interface LiveResult { ok: boolean; status: string; detail?: string; at?: string }

/** Live checks that must pass before a workflow using the provider counts as live-verified. */
export const LIVE_CHECKS: Record<string, string[]> = {
  whatsapp: ["whatsapp.templates_list", "whatsapp.send_test"],
  meta_graph: ["meta.whoami", "meta.page_read"],
  meta_marketing: ["meta.whoami", "meta.ad_account_read"],
  anthropic: ["anthropic.reply"],
};

export type TestStatus = "passed" | "guarded" | "precondition" | "failed" | "not_run";

/**
 * passed: every step ran. guarded: a policy, approval or wait stopped it as designed (with
 * integrations disabled, outbound steps must stop there). precondition: the API refused because
 * the fixture state cannot exist without a live provider (a 409). failed: a crash, a 5xx or an
 * input rejection. not_run: no recorded result.
 */
export function classify(r: EngineResult | undefined): { status: TestStatus; detail: string } {
  if (!r) return { status: "not_run", detail: "no result recorded" };
  if (r.status === "succeeded") return { status: "passed", detail: "all steps ran" };
  if (r.status === "blocked") return { status: "guarded", detail: `stopped by ${r.code}` };
  if (r.status === "waiting") return { status: "guarded", detail: "paused at a wait step" };
  if (r.status === "awaiting_approval") return { status: "guarded", detail: "paused for approval" };
  if (r.status === "failed" && r.code === "conflict") return { status: "precondition", detail: (r.message ?? "").slice(0, 120) };
  return { status: "failed", detail: `${r.code ?? r.status}: ${(r.message ?? "").slice(0, 120)}` };
}

export function liveStatus(integrations: string[], live: Record<string, LiveResult>): { status: "not_needed" | "verified" | "not_verified"; missing: string[] } {
  const needed = [...new Set(integrations.flatMap((i) => LIVE_CHECKS[i] ?? []))];
  if (needed.length === 0) return { status: "not_needed", missing: [] };
  const missing = needed.filter((k) => !(live[k]?.ok === true && live[k]?.status === "passed"));
  return { status: missing.length === 0 ? "verified" : "not_verified", missing };
}

function main() {
  const catalog = readJson<CatalogEntry[] | { workflows: CatalogEntry[] }>("workflows/dist/catalog.json", []);
  const entries = (Array.isArray(catalog) ? catalog : catalog.workflows).filter((w) => w.id.startsWith("MX-"));
  const engine = readJson<{ generated_at?: string; results: EngineResult[] }>("reports/workflow-engine-results.json", { results: [] });
  const liveReport = readJson<{ generated_at?: string; results: Record<string, LiveResult> }>("reports/integration-verification.json", { results: {} });
  const defined = new Set(MX_DEFS.map((d) => d.id));
  const byId = new Map(engine.results.map((r) => [r.id, r]));

  const rows = entries.map((w) => {
    const test = classify(byId.get(w.id));
    const live = liveStatus(w.integrations, liveReport.results);
    return {
      id: w.id, name: w.name, phase: w.phase, category: w.category, integrations: w.integrations,
      approvals: w.approval_actions ?? [],
      implementation: defined.has(w.id) ? "implemented" : "missing",
      automated_test: test.status, automated_detail: test.detail,
      live_verification: live.status, live_missing: live.missing,
    };
  });

  const count = <K extends keyof (typeof rows)[number]>(k: K) => rows.reduce<Record<string, number>>((a, r) => ({ ...a, [String(r[k])]: (a[String(r[k])] ?? 0) + 1 }), {});
  const summary = { total: rows.length, implementation: count("implementation"), automated_test: count("automated_test"), live_verification: count("live_verification") };
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(join(root, "reports/workflow-status.json"), `${JSON.stringify({ generated_at: new Date().toISOString(), engine_results_at: engine.generated_at ?? null, live_results_at: liveReport.generated_at ?? null, summary, workflows: rows }, null, 2)}\n`);

  const icon = (s: string) => ({ implemented: "✅", passed: "✅", guarded: "🛡️", precondition: "⏸️", failed: "❌", not_run: "—", missing: "❌", verified: "✅", not_verified: "⏳", not_needed: "n/a" })[s] ?? s;
  const md = [
    "# Workflow status",
    "",
    "Generated by `npm run workflow:status` from evidence files; do not edit by hand.",
    "",
    `- Engine results: ${engine.generated_at ?? "none"} (tests/integration/workflow-coverage.test.ts)`,
    `- Live integration results: ${liveReport.generated_at ?? "none"} (scripts/verify-integrations.ts)`,
    "",
    "| | Count |",
    "|---|---|",
    `| Workflows | ${summary.total} |`,
    ...Object.entries(summary.implementation).map(([k, v]) => `| Implementation: ${k} | ${v} |`),
    ...Object.entries(summary.automated_test).map(([k, v]) => `| Automated test: ${k} | ${v} |`),
    ...Object.entries(summary.live_verification).map(([k, v]) => `| Live verification: ${k} | ${v} |`),
    "",
    "**Automated test** — ✅ passed: every step ran with sample input. 🛡️ guarded: a policy, approval or wait step stopped the run as designed (integrations are disabled in tests, so outbound steps must stop there). ⏸️ precondition: the API refused because the needed state only exists after a live provider call. ❌ failed: a crash, server error or input rejection.",
    "",
    "**Live verification** — ✅ only when every real integration check for the providers the workflow uses passed against authorized credentials. ⏳ not verified: the listed checks have not passed (skipped for missing credentials counts as not verified). n/a: internal only.",
    "",
    "| ID | Name | Integrations | Implementation | Automated test | Live verification |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.name} | ${r.integrations.join(", ")} | ${icon(r.implementation)} | ${icon(r.automated_test)} ${r.automated_test === "passed" ? "" : r.automated_detail.replace(/\|/g, "/")} | ${icon(r.live_verification)} ${r.live_missing.join(", ")} |`),
    "",
  ].join("\n");
  writeFileSync(join(root, "docs/WORKFLOW-STATUS.md"), md);
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
