/*
 * MIKXX Connect command line, for any project with Node 22+ (websites,
 * Expo apps, CI jobs). No dependencies.
 *
 *   node mikxx-connect/cli.ts heartbeat
 *   node mikxx-connect/cli.ts progress progress-input.json   # ProgressInput or ProgressData JSON
 *   node mikxx-connect/cli.ts progress --dry-run file.json   # validate and print, send nothing
 *   node mikxx-connect/cli.ts flush
 *   node mikxx-connect/cli.ts actions                         # list verified requests, run nothing
 *
 * Reads MIKXX_CONNECT_URL, MIKXX_PROJECT_ID, MIKXX_CONNECT_KEY_ID and
 * MIKXX_CONNECT_SECRET from the environment, never from files in the
 * repository. Queue and sync state go to MIKXX_CONNECT_DIR (default .mikxx/).
 * Exit code 0 also when mikxx.com is unreachable and the report was queued.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildProgress, createConnector, parseProgressReport, CONNECTOR_VERSION } from "./index.ts";
import { fileQueue, fileState } from "./file-queue.ts";

const [cmd, ...rest] = process.argv.slice(2);
const dry = rest.includes("--dry-run");
const file = rest.find((a) => !a.startsWith("--"));

async function loadProgress() {
  if (!file) throw new Error("progress needs a JSON file.");
  const raw = JSON.parse(await readFile(file, "utf8"));
  const data = "progressSchemaVersion" in raw ? raw : buildProgress({ sdkVersion: CONNECTOR_VERSION, ...raw });
  const checked = parseProgressReport(data);
  if (!checked.ok) {
    console.error(`Invalid progress report:\n- ${checked.errors.join("\n- ")}`);
    process.exit(2);
  }
  return data;
}

async function main() {
  if (cmd === "progress" && dry) {
    const data = await loadProgress();
    console.log(JSON.stringify({ status: data.status, tasks: data.tasks, modules: data.modules.length }, null, 2));
    return;
  }
  const env = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} isn't set.`);
    return v;
  };
  const dir = process.env.MIKXX_CONNECT_DIR || ".mikxx";
  const mikxx = createConnector({
    baseUrl: env("MIKXX_CONNECT_URL"),
    projectId: env("MIKXX_PROJECT_ID"),
    keyId: env("MIKXX_CONNECT_KEY_ID"),
    secret: env("MIKXX_CONNECT_SECRET"),
    queue: fileQueue(join(dir, "queue.json")),
    state: fileState(join(dir, "state.json")),
  });
  let out: unknown;
  if (cmd === "heartbeat") out = await mikxx.heartbeat({ siteVersion: process.env.GIT_COMMIT });
  else if (cmd === "flush") out = await mikxx.flush();
  else if (cmd === "progress") {
    await mikxx.flush();
    out = await mikxx.progress(await loadProgress(), { force: rest.includes("--force") });
  } else if (cmd === "actions") {
    const got = await mikxx.fetchActions();
    out = got.ok ? got.actions.map(({ actionId, type, verified, expiresAt }) => ({ actionId, type, verified, expiresAt })) : got;
  } else {
    console.error("Usage: cli.ts heartbeat | flush | progress [--dry-run] [--force] <file.json> | actions");
    process.exit(64);
  }
  console.log(JSON.stringify(out, null, 2));
  const r = out as { ok?: boolean; queued?: boolean };
  if (r && r.ok === false && !r.queued) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
