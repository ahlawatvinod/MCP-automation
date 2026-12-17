/**
 * Writes docs/TEST-REPORT.md from recorded evidence only: reports/test-results.json (vitest),
 * reports/checks.json (scripts/run-checks.ts) and reports/integration-verification.json
 * (scripts/verify-integrations.ts). Run after `npm run check`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = <T>(p: string, d: T): T => (existsSync(join(root, p)) ? (JSON.parse(readFileSync(join(root, p), "utf8")) as T) : d);

type Assertion = { status: string };
type FileResult = { name: string; status: string; assertionResults: Assertion[] };
const tests = read<{ numTotalTests?: number; numPassedTests?: number; numFailedTests?: number; numPendingTests?: number; startTime?: number; testResults?: FileResult[] }>("reports/test-results.json", {});
const checks = read<Record<string, { ok: boolean; at: string; seconds: number; tail?: string }>>("reports/checks.json", {});
const live = read<{ generated_at?: string; results?: Record<string, { ok: boolean; status?: string; detail?: string }> }>("reports/integration-verification.json", {});

const files = (tests.testResults ?? [])
  .map((f) => ({
    file: relative(root, f.name),
    passed: f.assertionResults.filter((a) => a.status === "passed").length,
    failed: f.assertionResults.filter((a) => a.status === "failed").length,
    other: f.assertionResults.filter((a) => !["passed", "failed"].includes(a.status)).length,
  }))
  .sort((a, b) => a.file.localeCompare(b.file));

const oneLine = (s?: string) => (s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim().slice(0, 220);
const md: string[] = [
  "# Test report",
  "",
  `Generated ${new Date().toISOString()} by \`tsx scripts/test-report.ts\` from files in \`reports/\`. Re-run \`npm run check\` and this script to refresh it.`,
  "",
  "## Automated tests",
  "",
  `Run started ${tests.startTime ? new Date(tests.startTime).toISOString() : "unknown"}: **${tests.numPassedTests ?? 0} passed**, ${tests.numFailedTests ?? 0} failed, ${tests.numPendingTests ?? 0} skipped, of ${tests.numTotalTests ?? 0}.`,
  "Integration tests use a real PostgreSQL 16 database with row-level security. Meta and Claude are replaced by recording fakes; nothing is sent anywhere.",
  "",
  "| File | Passed | Failed | Skipped |",
  "|---|---|---|---|",
  ...files.map((f) => `| \`${f.file}\` | ${f.passed} | ${f.failed} | ${f.other} |`),
  "",
  "## Build and deployment checks",
  "",
  "| Check | Result | When | Notes |",
  "|---|---|---|---|",
  ...Object.entries(checks)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `| ${k} | ${v.ok ? "pass" : "**fail**"} | ${v.at.slice(0, 16).replace("T", " ")} | ${v.ok ? oneLine(k === "docker_build" || k === "compose_smoke" ? v.tail : "") : oneLine(v.tail)} |`),
  "",
  "## Live integration verification",
  "",
  `Last run: ${live.generated_at ?? "never"}. A check counts only when it passed against the real service; *skipped* means it was not run.`,
  "",
  "| Check | Result | Detail |",
  "|---|---|---|",
  ...Object.entries(live.results ?? {}).map(([k, v]) => `| ${k} | ${v.ok ? "verified" : v.status === "skipped" ? "skipped" : "**failed**"} | ${oneLine(v.detail)} |`),
  "",
  "No external integration (WhatsApp Cloud API, Meta Graph, Meta Marketing, Anthropic) has been verified live yet. Run `npm run verify:integrations` on a server with credentials; see `.env.example` for the `VERIFY_*` variables.",
  "",
];
writeFileSync(join(root, "docs/TEST-REPORT.md"), md.join("\n"));
console.log(`docs/TEST-REPORT.md: ${files.length} test files, ${Object.keys(checks).length} checks, ${Object.keys(live.results ?? {}).length} live checks`);
