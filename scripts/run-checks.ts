/**
 * Runs the build checks and records pass/fail as evidence for scripts/readiness.ts.
 * Usage: tsx scripts/run-checks.ts [check ...]   (default: all)
 * Results merge into reports/checks.json; a check that is not run keeps its earlier result.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "reports/checks.json");

const CHECKS: Record<string, { cmd: string; ok?: (stdout: string, code: number) => boolean }> = {
  typecheck: { cmd: "npx tsc -p tsconfig.json --noEmit" },
  tests_all_green: { cmd: "npx vitest run --reporter=default --reporter=json --outputFile=reports/test-results.json" },
  compose_config: { cmd: "MIKXX_ENV_FILE=.env.example docker compose --env-file .env.example config -q" },
  docker_build: { cmd: "MIKXX_ENV_FILE=.env.example docker compose --env-file .env.example build" },
  dashboard_build: { cmd: "npm run build -w @mikxx/dashboard" },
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
