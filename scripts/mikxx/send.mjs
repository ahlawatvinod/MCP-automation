// Validates and sends a ProgressInput through the pinned SDK (integrations/mikxx-connect).
// Credentials come from the environment only: MIKXX_CONNECT_URL, MIKXX_PROJECT_ID, MIKXX_CONNECT_KEY_ID, MIKXX_CONNECT_SECRET.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "../..");
const dir = path.resolve(root, process.env.MIKXX_CONNECT_DIR || ".mikxx");
const KEYS = ["MIKXX_CONNECT_URL", "MIKXX_PROJECT_ID", "MIKXX_CONNECT_KEY_ID", "MIKXX_CONNECT_SECRET"];

export function git(...args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** The SDK's id rule: letters, digits and . _ : - (80 at most). */
export const taskId = (s) => s.replace(/[^A-Za-z0-9._:-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80);

export function repository(url) {
  const dirty = git("status", "--porcelain");
  return { url, branch: git("rev-parse", "--abbrev-ref", "HEAD"), commit: git("rev-parse", "HEAD"), dirty: dirty === null ? null : dirty.length > 0 };
}

/** Exit code: 0 sent, unchanged, queued or not configured; anything else is a refused or invalid report. */
export function send(input, { dryRun = false } = {}) {
  const missing = KEYS.filter((k) => !process.env[k]);
  if (!dryRun && missing.length) {
    console.log(`MIKXX not configured (missing ${missing.join(", ")}). Nothing sent.`);
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  // Verified means mikxx.com accepted a report from here, never assumed. Kept per server and project.
  const verifiedFile = path.join(dir, "verified.json");
  const verified = existsSync(verifiedFile) ? JSON.parse(readFileSync(verifiedFile, "utf8")) : {};
  const target = `${process.env.MIKXX_CONNECT_URL}#${process.env.MIKXX_PROJECT_ID}`;
  const verifiedAt = verified[target] ?? null;
  const file = path.join(dir, "progress-input.json");
  writeFileSync(file, JSON.stringify({ ...input, integration: { installed: true, verified: !!verifiedAt, verifiedAt } }, null, 1));
  const cli = path.join(root, "integrations/mikxx-connect/cli.ts");
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "progress", ...(dryRun ? ["--dry-run"] : []), file], {
    encoding: "utf8",
    env: { ...process.env, MIKXX_CONNECT_DIR: dir },
  });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  if (!dryRun && run.status === 0 && !verifiedAt) {
    const out = JSON.parse(run.stdout);
    if (out.ok && (out.status === 200 || out.status === 201)) writeFileSync(verifiedFile, JSON.stringify({ ...verified, [target]: new Date().toISOString() }));
  }
  return run.status ?? 1;
}
