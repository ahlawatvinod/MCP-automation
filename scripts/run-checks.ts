/**
 * Runs the build checks and records pass/fail as evidence for scripts/readiness.ts.
 * Usage: tsx scripts/run-checks.ts [check ...]   (default: all)
 * Results merge into reports/checks.json; a check that is not run keeps its earlier result.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "reports/checks.json");

// Compose refuses empty secrets, so the config/build checks use a throwaway env file:
// .env.example with the stack's own secrets filled by random strings. Nothing real, never committed.
function checkEnvFile(): string {
  const file = join(root, "reports/tmp/check.env");
  mkdirSync(dirname(file), { recursive: true });
  const lines = readFileSync(join(root, ".env.example"), "utf8").split("\n").map((line) => {
    // Only the stack's own secrets get throwaway values; optional settings (URLs, Meta, Anthropic,
    // VERIFY_*) stay empty so nothing looks configured that is not.
    const m = /^(POSTGRES_SUPERUSER_PASSWORD|MIKXX_DB_OWNER_PASSWORD|MIKXX_DB_APP_PASSWORD|REDIS_PASSWORD|MIKXX_MASTER_KEY|JWT_SECRET)=$/.exec(line);
    if (!m) return line;
    // The vault key must be 32 bytes, base64; hex for the rest keeps database URLs valid.
    return `${m[1]}=${m[1] === "MIKXX_MASTER_KEY" ? randomBytes(32).toString("base64") : randomBytes(24).toString("hex")}`;
  });
  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  return "reports/tmp/check.env";
}
const ENV = checkEnvFile();

const CHECKS: Record<string, { cmd: string; ok?: (stdout: string, code: number) => boolean }> = {
  typecheck: { cmd: "npx tsc -p tsconfig.json --noEmit" },
  // Also records each workflow's coverage outcome (reports/workflow-engine-results.json) for npm run workflow:status.
  tests_all_green: { cmd: "MIKXX_WRITE_REPORTS=1 npx vitest run --reporter=default --reporter=json --outputFile=reports/test-results.json && npx tsx scripts/workflow-status.ts" },
  compose_config: { cmd: `MIKXX_ENV_FILE=${ENV} docker compose --env-file ${ENV} config -q` },
  docker_build: { cmd: `MIKXX_ENV_FILE=${ENV} docker compose --env-file ${ENV} build` },
  dashboard_build: { cmd: "npm run build -w @mikxx/dashboard" },
  // Real API on the test database (migrated by the test run above), every page, no mocks.
  dashboard_screens: { cmd: "npm run build -w @mikxx/dashboard && npx tsx scripts/check-dashboard.ts" },
  npm_audit: {
    cmd: "npm audit --omit=dev --json",
    ok: (stdout) => {
      try {
        const v = JSON.parse(stdout).metadata?.vulnerabilities ?? {};
        return (v.high ?? 0) === 0 && (v.critical ?? 0) === 0;
      } catch {
        return false;
      }
    },
  },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CHECKS);
const results: Record<string, { ok: boolean; at: string; seconds: number; tail?: string }> = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : {};
mkdirSync(join(root, "reports"), { recursive: true });

for (const key of wanted) {
  const check = CHECKS[key];
  if (!check) throw new Error(`Unknown check ${key}. Known: ${Object.keys(CHECKS).join(", ")}`);
  const t0 = Date.now();
  const r = spawnSync("bash", ["-lc", check.cmd], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const ok = check.ok ? check.ok(r.stdout, r.status ?? 1) : r.status === 0;
  const tail = (r.stdout + r.stderr).trim().split("\n").slice(-6).join("\n");
  results[key] = { ok, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), ...(ok ? {} : { tail }) };
  console.log(`${ok ? "PASS" : "FAIL"} ${key} (${results[key].seconds}s)${ok ? "" : "\n" + tail}`);
}
writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
