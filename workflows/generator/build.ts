/**
 * Builds the Mikxx workflow catalog for the built-in engine:
 *   workflows/dist/catalog.json   CatalogEntry[] loaded by POST /v1/admin/workflows/sync
 *   docs/WORKFLOWS.md, workflows/README.md   generated documentation
 * Run: npm run workflows:build
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CatalogEntry, IntegrationTestStatus, WorkflowSpec } from "@mikxx/core";
import { ALL_DEFS, MCP_TOOLS, PHASES } from "../catalog/index.ts";
import { type Def, EPILOGUE, ERROR_HANDLER, EVENT_NAMES, PRELUDE, toSpec } from "../catalog/dsl.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const OUT = {
  catalog: join(ROOT, "workflows/dist/catalog.json"),
  doc: join(ROOT, "docs/WORKFLOWS.md"),
  readme: join(ROOT, "workflows/README.md"),
};

/** JSON with object keys sorted, so the hash does not depend on property order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

const CATALOG_FILES = ["subworkflows.ts", "core.ts", "engagement.ts", "growth.ts", "operations.ts"].map((f) => join(ROOT, "workflows/catalog", f));
let sourceCache: Map<string, string> | undefined;

/**
 * TypeScript source of each definition, read from the catalog files (each definition is a
 * top-level array element starting "  {" and ending "  },"), plus the shared prelude source
 * for MX workflows. Using the source text, not Function#toString, keeps the hash identical
 * whichever toolchain (tsx, vitest, a bundler) loaded the code. Whitespace is collapsed.
 */
export function definitionSource(id: string): string {
  if (!sourceCache) {
    sourceCache = new Map();
    for (const file of CATALOG_FILES) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\n {2}\{\n {4}id: "((?:MX|SW)-\d{3})"[\s\S]*?\n {2}\},/g)) sourceCache.set(m[1]!, m[0].replace(/\s+/g, " ").trim());
    }
    const dsl = readFileSync(join(ROOT, "workflows/catalog/dsl.ts"), "utf8");
    const prelude = dsl.match(/export function expandFlow[\s\S]*?\n\}\n/)?.[0] ?? "";
    sourceCache.set("__prelude__", prelude.replace(/\s+/g, " ").trim());
  }
  const src = sourceCache.get(id);
  if (!src) throw new Error(`source of ${id} not found in workflows/catalog`);
  return id.startsWith("MX-") ? `${src}\n${sourceCache.get("__prelude__")}` : src;
}

/** sha256 of the canonical spec JSON plus the definition's source (all its step functions). */
export function definitionHash(def: Def, spec: WorkflowSpec = toSpec(def), source: string = definitionSource(def.id)): string {
  return createHash("sha256").update(canonicalJson(spec)).update("\n").update(source).digest("hex");
}

/** Honest per-workflow status: never live_verified from this repository. */
export function testStatus(spec: WorkflowSpec): IntegrationTestStatus {
  return spec.integrations.every((i) => i === "internal") ? "contract_tested" : "not_tested";
}

function validate(specs: WorkflowSpec[]): void {
  const ids = new Set<string>();
  for (const s of specs) {
    if (ids.has(s.id)) throw new Error(`duplicate id ${s.id}`);
    ids.add(s.id);
  }
  for (const s of specs) {
    for (const r of [...s.subworkflows, ...s.depends_on]) if (!ids.has(r)) throw new Error(`${s.id} references unknown ${r}`);
    if (s.phase < 1 || s.phase > 17) throw new Error(`${s.id} has phase ${s.phase}`);
  }
}

export function buildCatalog(): { entries: CatalogEntry[]; files: { path: string; content: string }[] } {
  const specs = ALL_DEFS.map(toSpec);
  validate(specs);
  const entries: CatalogEntry[] = ALL_DEFS.map((def, i) => ({ ...specs[i]!, definition_hash: definitionHash(def, specs[i]) }));
  return {
    entries,
    files: [
      { path: OUT.catalog, content: JSON.stringify(entries, null, 2) + "\n" },
      { path: OUT.doc, content: workflowsDoc(entries) },
      { path: OUT.readme, content: readme(entries) },
    ],
  };
}

// Docs -------------------------------------------------------------------------------------
const esc = (s: string) => s.replace(/\|/g, "\\|");
const mid = (id: string) => id.replace("-", "");
const trig = (s: WorkflowSpec) => (s.trigger.type === "cron" ? `cron \`${s.trigger.detail}\`` : s.trigger.type === "event" ? `event \`${s.trigger.detail}\`` : s.trigger.type);

function workflowsDoc(entries: CatalogEntry[]): string {
  const mx = entries.filter((e) => e.kind === "workflow");
  const sw = entries.filter((e) => e.kind === "subworkflow");
  const byId = new Map(entries.map((e) => [e.id, e]));
  const L: string[] = [];
  L.push("# Mikxx workflow catalog", "");
  L.push("> Generated by `npm run workflows:build` from `workflows/catalog/*.ts`. Do not edit by hand.", "");
  L.push(
    `${mx.length} workflows (MX) and ${sw.length} reusable sub-workflows (SW) run on the **built-in Mikxx workflow engine** (\`workflows/engine\`). There is no n8n or other external automation runtime. Claude reaches the same capabilities through the Mikxx MCP server, whose tools call the same API.`,
    "",
  );

  L.push("## How workflows run", "");
  L.push("- **Engine.** `runWorkflow(id, { brandId, input, trigger, api, runId })` executes a workflow's flow step by step. It is pure TypeScript with no database or network of its own: every action is an HTTP call to the Mikxx API through the host's `ApiPort`, made with the engine's brand-scoped principal. Workflows never call Meta directly; the API enforces consent, opt-outs, the 24-hour window, approved templates, rate limits, budgets, sandbox recipients, live mode and approvals.");
  L.push("- **Run records.** The worker host creates the `workflow_runs` row (queued) and passes its id. Every MX workflow then runs `SW-001` resolve brand context → `SW-014` load config (blocked when the workflow is disabled for the brand) → `SW-002` mark the run running → its own steps → `SW-003` record the finish. The host also writes the final status, state, resume time and approval id from the result.");
  L.push("- **Results.** `succeeded`; `blocked` (a policy refusal `422 policy.*`, a disabled workflow, a rejected/expired approval, or a step that stopped it); `failed` (5xx after two retries, other 4xx, or a step error; the run is marked failed and `SW-004` notifies admins); `awaiting_approval` (a call answered `202 {approval_required}` and the next approval gate paused the run); `waiting` (a wait longer than 5 seconds). The last two return a JSON `state` the host stores and passes back to resume.");
  L.push("- **Approvals.** Workflows only request approvals; people decide them in the dashboard. When the decision arrives (`approval.decided`) the host resumes the run: approved or executed continues, anything else ends it as blocked.");
  L.push("");
  L.push("### Triggers", "");
  L.push("| Trigger | Count | How it starts |", "|---|---|---|");
  const count = (t: string) => mx.filter((e) => e.trigger.type === t).length;
  L.push(`| cron | ${count("cron")} | The worker evaluates each enabled workflow's 5-field cron expression every minute in the brand's time zone (\`cronMatches\`, \`dueWorkflows\`). |`);
  L.push(`| event | ${count("event")} | The API/worker dispatches platform events by name; \`workflowsForEvent(name)\` lists the workflows to start, with the event payload as input. |`);
  L.push(`| manual | ${count("manual")} | Started from the dashboard, the run endpoint or an MCP client, with an input object. |`);
  L.push(`| webhook | ${count("webhook")} | An external system (the brand's store, website form, privacy form) posts to the Mikxx run endpoint; the payload becomes the input. |`);
  L.push("");
  L.push("Events: " + EVENT_NAMES.map((e) => `\`${e}\``).join(", ") + ".", "");

  L.push("## Integration test status", "");
  L.push("- `contract_tested`: uses only the Mikxx API. Every path is checked against `docs/API-CONTRACT.md`, and the workflow runs to completion on the engine against a scripted API in `tests/unit/workflows.test.ts`. It has not been run against live data.");
  L.push("- `not_tested`: also depends on WhatsApp, Meta Graph, Meta Marketing or Anthropic through the API. Those integrations have not been verified from this catalog; they must pass the API's real sandbox tests (`POST /v1/brands/{brandId}/integrations/{provider}/test`) before the workflow is enabled.");
  L.push("- No workflow is `live_verified`.", "");

  L.push("## Counts per phase", "", "| Phase | Name | Workflows | Approval-gated |", "|---|---|---|---|");
  for (const [p, name] of Object.entries(PHASES)) {
    const inPhase = mx.filter((e) => e.phase === Number(p));
    L.push(`| ${p} | ${name} | ${inPhase.length} | ${inPhase.filter((e) => e.requires_approval).length} |`);
  }
  L.push(`| | **Total** | **${mx.length}** | **${mx.filter((e) => e.requires_approval).length}** |`, "");

  L.push("## Workflows", "");
  L.push("| ID | Name | Phase | Trigger | Approval | Integrations | Depends on | Integration test status |", "|---|---|---|---|---|---|---|---|");
  for (const e of mx) {
    L.push(`| ${e.id} | ${esc(e.name)} | ${e.phase} | ${esc(trig(e))} | ${e.requires_approval ? e.approval_actions.join(", ") : "no"} | ${e.integrations.join(", ")} | ${e.depends_on.join(", ") || "—"} | ${testStatus(e)} |`);
  }
  L.push("");

  L.push("## Sub-workflows", "");
  L.push("| ID | Name | API calls | Used by |", "|---|---|---|---|");
  for (const s of sw) {
    const users = entries.filter((e) => e.subworkflows.includes(s.id)).length;
    L.push(`| ${s.id} | ${esc(s.name)} | ${s.api_calls.map((c) => `\`${c.method} ${c.path.replace("/v1/brands/{brandId}", "…")}\``).join("<br>") || "—"} | ${s.id === ERROR_HANDLER ? "engine (after any failure)" : users} |`);
  }
  L.push("", `\`${PRELUDE.join("`, `")}\` run before and \`${EPILOGUE.join("`, `")}\` after every MX workflow; \`${ERROR_HANDLER}\` runs after any MX failure.`, "");

  L.push("## Sub-workflow reuse matrix", "", "Number of workflows in each phase that run the sub-workflow.", "");
  const phases = Object.keys(PHASES).map(Number);
  L.push(`| Sub-workflow | ${phases.map((p) => `P${p}`).join(" | ")} | Total |`, `|---|${phases.map(() => "---").join("|")}|---|`);
  for (const s of sw) {
    const counts = phases.map((p) => entries.filter((e) => e.kind === "workflow" && e.phase === p && e.subworkflows.includes(s.id)).length);
    L.push(`| ${s.id} ${esc(s.name)} | ${counts.map((c) => (c ? String(c) : "·")).join(" | ")} | ${counts.reduce((a, b) => a + b, 0)} |`);
  }
  L.push("");

  L.push("## Dependency graphs per phase", "", "Solid arrows: `depends_on` (the source must be set up or run first). Dotted arrows: phase-specific sub-workflows (the universal prelude and epilogue are omitted).", "");
  const universal = new Set<string>([...PRELUDE, ...EPILOGUE]);
  for (const [p, name] of Object.entries(PHASES)) {
    const inPhase = mx.filter((e) => e.phase === Number(p));
    L.push(`### Phase ${p} — ${name}`, "", "```mermaid", "flowchart LR");
    const declared = new Set<string>();
    const node = (id: string) => {
      if (declared.has(id)) return mid(id);
      declared.add(id);
      const e = byId.get(id)!;
      const label = `${id} ${e.name.replace(/"/g, "'")}`;
      return `${mid(id)}${id.startsWith("SW-") ? `[["${label}"]]` : e.phase === Number(p) ? `["${label}"]` : `("${label} (phase ${e.phase})")`}`;
    };
    for (const e of inPhase) {
      L.push(`  ${node(e.id)}`);
      for (const d of e.depends_on) L.push(`  ${node(d)} --> ${mid(e.id)}`);
      for (const s of e.subworkflows.filter((x) => !universal.has(x))) L.push(`  ${mid(e.id)} -.-> ${node(s)}`);
    }
    L.push("```", "");
  }
  return L.join("\n");
}

function readme(entries: CatalogEntry[]): string {
  const mx = entries.filter((e) => e.kind === "workflow");
  const sw = entries.filter((e) => e.kind === "subworkflow");
  const tools = new Map<string, number>();
  for (const e of entries) for (const t of e.mcp_tools) tools.set(t, (tools.get(t) ?? 0) + 1);
  const unreferenced = MCP_TOOLS.filter((t) => !tools.has(t));
  const endpoints = new Map<string, number>();
  for (const e of entries) for (const c of e.api_calls) endpoints.set(`${c.method} ${c.path}`, (endpoints.get(`${c.method} ${c.path}`) ?? 0) + 1);
  const actions = [...new Set(entries.flatMap((e) => e.approval_actions))].sort();

  const L: string[] = [];
  L.push("# Mikxx workflows", "", "> Generated by `npm run workflows:build`. Edit `workflows/catalog/*.ts`, not this file.", "");
  L.push(`${mx.length} workflows (MX-001…MX-${String(mx.length).padStart(3, "0")}) and ${sw.length} sub-workflows (SW-001…SW-${String(sw.length).padStart(3, "0")}), defined as typed TypeScript and run by the built-in Mikxx engine. No n8n. The table, reuse matrix and dependency graphs are in [docs/WORKFLOWS.md](../docs/WORKFLOWS.md).`, "");

  L.push("## Layout", "", "| Path | What |", "|---|---|");
  L.push("| `catalog/api.ts` | The only API endpoints workflows may call (from `docs/API-CONTRACT.md`; brand-scoped engine principal) |");
  L.push("| `catalog/tools.ts` | MCP tool names workflows reference |");
  L.push("| `catalog/dsl.ts` | Authoring DSL (`call`, `sub`, `code`, `branch`, `gate`, `wait`, `each`), `Ctx`, triggers, `EVENT_NAMES`, spec conversion |");
  L.push("| `catalog/lib.ts` | Helpers for step functions, `StopWorkflow` |");
  L.push("| `catalog/subworkflows.ts` | SW-001…SW-016 |");
  L.push("| `catalog/core.ts`, `engagement.ts`, `growth.ts`, `operations.ts` | MX workflows for phases 1-6, 7-10, 11-13, 14-17 |");
  L.push("| `engine/` | `runWorkflow` (runner.ts), cron matcher (schedule.ts), event routing (events.ts), types |");
  L.push("| `generator/build.ts` | Writes `dist/catalog.json` and the docs |");
  L.push("| `dist/catalog.json` | `CatalogEntry[]` with `definition_hash` (sha256 of the canonical spec plus the definition's TypeScript source) |", "");

  L.push("## Engine API (for the worker host)", "", "```ts");
  L.push("import { runWorkflow, cronMatches, dueWorkflows, workflowsForEvent, triggerOf, getDef, ALL_DEFS, EVENT_NAMES } from \"./workflows/engine/index.ts\";");
  L.push("const result = await runWorkflow(\"MX-059\", { brandId, input: { campaign_id }, trigger: \"manual\", api, runId });");
  L.push("// later, after approval.decided:");
  L.push("await runWorkflow(\"MX-059\", { brandId, input: {}, trigger: \"manual\", api, runId, resume: { state: result.state, approval: { id: result.approvalId!, status: \"approved\" } } });");
  L.push("```", "");
  L.push("`api` implements `ApiPort.request(method, path, { query, body })` against the Mikxx API with the engine principal. `sleep` and `now` are injectable for tests.", "");

  L.push("## Writing a step", "");
  L.push("- `call(apiKey, purpose, ctx => ({ params: { id }, query, body }))`. Without `params.id` the engine takes `{id}` from the matching `<resource>_id` field of the previous result or the input, then their `id`. Without `body` it sends the previous result.");
  L.push("- `code(text, ctx => value)`: the value becomes `ctx.last` (`undefined` keeps it). Throw with `done(reason)` or `block(reason)` from `lib.ts` to end the run early.");
  L.push("- `branch(condition, ctx => boolean, step)`, `each(purpose, ctx => items, call|sub)`, `wait(seconds, purpose, ctx => seconds?)`, `gate(purpose)` after an approval-gated call.");
  L.push("- `ctx.results` holds each step's result by its index in the workflow's own flow, plus by API key for calls and by SW id for sub-workflows.", "");

  L.push("## Phases", "", "| Phase | Name | Workflows |", "|---|---|---|");
  for (const [p, name] of Object.entries(PHASES)) {
    const ids = mx.filter((e) => e.phase === Number(p)).map((e) => e.id);
    L.push(`| ${p} | ${name} | ${ids[0]}…${ids[ids.length - 1]} (${ids.length}) |`);
  }
  L.push("", "## Sub-workflows", "");
  for (const s of sw) L.push(`- **${s.id} ${s.name}** — ${s.description}`);
  L.push("", "## MCP tool names referenced", "", `The MCP server should expose these ${tools.size} tools (name → number of catalog entries that reference it):`, "");
  for (const [t, n] of [...tools.entries()].sort()) L.push(`- \`${t}\` (${n})`);
  if (unreferenced.length) L.push("", `Also defined in \`catalog/tools.ts\` but not referenced by any entry: ${unreferenced.map((t) => `\`${t}\``).join(", ")}.`);
  L.push("", "## Approval actions requested", "", actions.map((a) => `\`${a}\``).join(", "), "");
  L.push("## API endpoints used", "", "| Endpoint | Entries |", "|---|---|");
  for (const [k, n] of [...endpoints.entries()].sort()) L.push(`| \`${k}\` | ${n} |`);
  L.push("");
  return L.join("\n");
}

export function writeCatalog(): CatalogEntry[] {
  const { entries, files } = buildCatalog();
  for (const f of files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.content);
  }
  return entries;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const entries = writeCatalog();
  const mx = entries.filter((e) => e.kind === "workflow").length;
  console.log(`Built ${mx} workflows and ${entries.length - mx} sub-workflows → workflows/dist/catalog.json, docs/WORKFLOWS.md, workflows/README.md`);
}
