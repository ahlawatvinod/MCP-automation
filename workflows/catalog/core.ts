import { branch, call, code, cron, type Def, each, event, gate, manual, sub } from "./dsl.ts";
import { alert, block, countBy, done, hoursSince, list, num, obj } from "./lib.ts";

const notify = (purpose: string) => sub("SW-008", purpose);

/** Phases 1-6: infrastructure, brand onboarding, Meta Business, WhatsApp, webhooks, Claude MCP. */
export const CORE: Def[] = [
  // Phase 1 — Infrastructure -------------------------------------------------------------
  {
    id: "MX-001", name: "Platform Health Probe", phase: 1, category: "infrastructure",
    description: "Checks API liveness and readiness (database, Redis, live_mode, outbound_paused, ai_available) and alerts admins when anything is degraded.",
    trigger: cron("*/5 * * * *"),
    flow: [
      call("health", "Liveness"),
      call("ready", "Readiness with live_mode, outbound_paused and ai_available flags"),
      code("List degraded components", (c) => {
        const r = obj(c.results.ready);
        const checks = obj(r.checks);
        const degraded = Object.entries(checks).filter(([, v]) => v !== true && v !== "ok" && obj(v).ok !== true).map(([k]) => k);
        if (r.ai_available === false && c.config.alert_on_ai_unavailable) degraded.push("ai");
        if (r.ok === false || r.status === "degraded") degraded.push("api");
        return { ok: degraded.length === 0, degraded, live_mode: r.live_mode ?? null, outbound_paused: r.outbound_paused ?? null };
      }),
      branch("any component is degraded", (c) => c.last.ok === false, notify("Alert admins that the platform is degraded")),
    ],
    outputs: { ok: "boolean", degraded: "string[]" },
    integrations: ["internal"], mcp: ["mikxx_integrations_status"], config: { alert_on_ai_unavailable: true },
  },
  {
    id: "MX-002", name: "Queue Backlog Monitor", phase: 1, category: "infrastructure",
    description: "Watches workflow runs stuck in running state as a proxy for worker backlog and alerts when the backlog passes a threshold.",
    trigger: cron("*/10 * * * *"),
    flow: [
      call("runsList", "List runs still running", () => ({ query: { status: "running" } })),
      code("Count runs running longer than the threshold", (c) => {
        const stuck = list(c.last).filter((r: any) => hoursSince(r?.started_at ?? r?.created_at, c.now()) * 60 > num(c.config.stuck_after_minutes, 30));
        return { stuck: stuck.length, ...alert("Workflow backlog", { stuck: stuck.length, ids: stuck.slice(0, 20).map((r: any) => r?.id) }, "high") };
      }),
      branch("backlog exceeds threshold", (c) => c.last.stuck > num(c.config.max_stuck_runs, 20), notify("Alert admins about the backlog")),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflow_runs_list"], config: { max_stuck_runs: 20, stuck_after_minutes: 30 },
  },
  {
    id: "MX-003", name: "Database Readiness Gate", phase: 1, category: "infrastructure",
    description: "Run before maintenance or deploys: confirms the API reports the database and Redis ready and blocks downstream automation if not.",
    trigger: manual(),
    flow: [
      call("ready", "Readiness probe"),
      code("Block unless database and redis are ready", (c) => {
        const checks = obj(c.last?.checks);
        const ok = (v: unknown) => v === true || v === "ok" || obj(v).ok === true;
        if (!ok(checks.database ?? checks.db) || !ok(checks.redis)) block("platform.not_ready", { checks });
        return { ready: true };
      }),
    ],
    outputs: { ready: "boolean" },
    integrations: ["internal"],
  },
  {
    id: "MX-004", name: "Workflow Catalog Drift Check", phase: 1, category: "infrastructure",
    description: "Compares the definition hashes of the catalog built into this engine with the workflow registry served by the API and reports any drift (registry not synced after a deploy).",
    trigger: cron("0 3 * * *"),
    inputs: { engine_hashes: "object" },
    flow: [
      call("workflowsCatalog", "Load the registry with definition hashes"),
      code("Compare registry hashes with the engine's catalog hashes", (c) => {
        const engine = obj(c.input.engine_hashes ?? c.vars.engine_hashes);
        const registry = Object.fromEntries(list(c.last).map((w: any) => [w?.id, w?.definition_hash]));
        const drift = Object.keys(engine).filter((id) => registry[id] !== engine[id]);
        const missing = Object.keys(registry).filter((id) => !(id in engine));
        return { drift, missing, ...alert("Workflow registry drift", { drift: drift.slice(0, 50), missing: missing.slice(0, 50) }, "high") };
      }),
      branch("drift found", (c) => c.last.drift.length > 0 || c.last.missing.length > 0, notify("Report drifted workflows")),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflows_list"],
  },
  {
    id: "MX-005", name: "Nightly Run Cleanup Report", phase: 1, category: "infrastructure",
    description: "Summarises the last day's workflow runs by status and lists runs that never finished.",
    trigger: cron("15 1 * * *"),
    flow: [
      call("runsList", "Recent runs", () => ({ query: { limit: 200 } })),
      code("Group by status; list unfinished runs older than a day", (c) => {
        const runs = list(c.last).filter((r: any) => hoursSince(r?.started_at ?? r?.created_at, c.now()) <= 48);
        const unfinished = runs.filter((r: any) => ["running", "queued"].includes(r?.status) && hoursSince(r?.started_at ?? r?.created_at, c.now()) > 24);
        return { by_status: countBy(runs, (r: any) => r?.status), unfinished: unfinished.map((r: any) => r?.id) };
      }),
    ],
    outputs: { by_status: "object", unfinished: "array" },
    integrations: ["internal"], mcp: ["mikxx_workflow_runs_list"],
  },
  {
    id: "MX-006", name: "Config Version Snapshot", phase: 1, category: "infrastructure",
    description: "Records the config version history of the catalog workflows the brand configured, so changes can be traced.",
    trigger: cron("0 2 * * 0"),
    flow: [
      call("workflowsCatalog", "List workflows"),
      code("Pick the workflows to snapshot", (c) => list(c.last).map((w: any) => w?.id).filter(Boolean).slice(0, num(c.config.max_workflows, 150))),
      each("configured workflow", (c) => c.last, call("wfConfigHistory", "Read config history", (c) => ({ params: { id: c.vars.item } })), 50),
      code("Build the snapshot of latest versions", (c) => ({
        snapshot: list(c.last).map((h: any) => {
          const latest = list(h)[0] ?? obj(h);
          return { workflow_id: latest?.workflow_id ?? null, version: latest?.version ?? null, changed_by: latest?.changed_by ?? null };
        }),
      })),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflows_list", "mikxx_workflows_get_config"], config: { max_workflows: 150 },
  },
  {
    id: "MX-007", name: "Environment Smoke Test", phase: 1, category: "infrastructure",
    description: "Non-destructive smoke test of an environment: health, identity, brand, integrations and catalog reads. Sends nothing.",
    trigger: manual(),
    flow: [
      call("health", "Liveness"),
      call("me", "Confirm the engine principal and scopes"),
      call("brandGet", "Brand reachable"),
      call("integrationsList", "Integration states readable"),
      call("workflowsCatalog", "Catalog readable"),
      code("Summarise the checks", (c) => {
        const checks = ["health", "me", "brandGet", "integrationsList", "workflowsCatalog"].map((k) => ({ check: k, ok: c.results[k] !== undefined }));
        return { passed: checks.every((x) => x.ok), checks };
      }),
    ],
    outputs: { passed: "boolean", checks: "array" },
    integrations: ["internal"], mcp: ["mikxx_brands_get", "mikxx_integrations_status", "mikxx_workflows_list"],
  },

  // Phase 2 — Brand onboarding ----------------------------------------------------------
  {
    id: "MX-008", name: "New Brand Onboarding Checklist", phase: 2, category: "onboarding",
    description: "Builds the onboarding checklist for a new brand (members, integrations, knowledge base, templates) and posts open items to the admin inbox.",
    trigger: manual(),
    flow: [
      call("membersGet", "Team members"),
      call("integrationsList", "Integration states"),
      call("kbList", "Knowledge base documents"),
      call("templatesList", "Templates"),
      code("Compute checklist items and completion", (c) => {
        const integ = list(c.results.integrationsList);
        const state = (p: string) => integ.find((i: any) => i?.provider === p)?.state ?? "disabled";
        const items = [
          { item: "At least two members", done: list(c.results.membersGet).length >= 2 },
          { item: "WhatsApp sandbox verified", done: ["sandbox_verified", "live"].includes(state("whatsapp")) },
          { item: "Anthropic sandbox verified", done: ["sandbox_verified", "live"].includes(state("anthropic")) },
          { item: "Five or more KB documents", done: list(c.results.kbList).length >= 5 },
          { item: "One approved template", done: list(c.results.templatesList).some((t: any) => t?.status === "APPROVED") },
        ];
        const open = items.filter((i) => !i.done);
        return { completion: Math.round(((items.length - open.length) / items.length) * 100), open_items: open, ...alert("Onboarding checklist", open.map((o) => o.item)) };
      }),
      branch("items are open", (c) => c.last.open_items.length > 0, notify("Post open checklist items")),
    ],
    outputs: { completion: "number", open_items: "array" },
    integrations: ["internal"], mcp: ["mikxx_brands_get", "mikxx_integrations_status", "mikxx_kb_list", "mikxx_templates_list"],
  },
  {
    id: "MX-009", name: "Website Content Import to KB", phase: 2, category: "onboarding",
    description: "Takes page text the brand supplied (dashboard upload) and stores each page as a KB document. It does not crawl sites.",
    trigger: manual("Dashboard upload of pages [{title, content, source_url}]"),
    inputs: { pages: "array!" },
    flow: [
      code("Validate and de-duplicate pages; drop empty content", (c) => {
        const seen = new Set<string>();
        const pages = list(c.input.pages).filter((p: any) => {
          const key = String(p?.source_url ?? p?.title ?? "");
          if (!p?.content || String(p.content).trim().length < 20 || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        if (pages.length === 0) done("no usable pages");
        return { items: pages, max_items: num(c.config.max_pages, 200) };
      }),
      sub("SW-015", "Check the batch size"),
      each("page", (c) => list(c.last.items), call("kbCreate", "Create one KB document per page", (c) => ({ body: { title: c.vars.item.title ?? c.vars.item.source_url, content: c.vars.item.content, source_url: c.vars.item.source_url, tags: ["website"] } })), 200),
      code("Count created documents", (c) => ({ created: list(c.last).length })),
    ],
    outputs: { created: "integer" },
    integrations: ["internal"], mcp: ["mikxx_kb_upsert"], config: { max_pages: 200 },
  },
  {
    id: "MX-010", name: "Team Access Review", phase: 2, category: "onboarding",
    description: "Monthly list of brand members and roles for an admin to confirm. Role changes stay in the dashboard (brand.member_role approval).",
    trigger: cron("0 9 1 * *"),
    flow: [
      call("membersGet", "List members and roles"),
      code("Flag owners and admins for review", (c) => {
        const members = list(c.last);
        const privileged = members.filter((m: any) => ["owner", "admin"].includes(m?.role));
        return { members: members.length, ...alert("Monthly access review", { privileged: privileged.map((m: any) => ({ email: m?.email, role: m?.role })), members: members.length }) };
      }),
      notify("Ask an admin to review access"),
    ],
    integrations: ["internal"], mcp: ["mikxx_brands_get"],
  },
  {
    id: "MX-011", name: "Brand Workflow Enablement Request", phase: 2, category: "onboarding",
    description: "Requests enabling a catalog workflow for the brand with its config. Enabling is approval-gated (workflow.enable); the workflow stays off until people approve.",
    trigger: manual("Admin chooses a workflow id and config"),
    inputs: { workflow_id: "string!", config: "object" },
    flow: [
      call("workflowGet", "Load the spec and dependency closure", (c) => ({ params: { id: c.input.workflow_id } })),
      code("Keep only known config keys", (c) => {
        const allowed = Object.keys(obj(obj(c.last?.config_schema).properties));
        const config = Object.fromEntries(Object.entries(obj(c.input.config)).filter(([k]) => allowed.includes(k)));
        return { enabled: true, config };
      }),
      call("wfConfigPut", "Save config with enabled=true (approval-gated)", (c) => ({ params: { id: c.input.workflow_id }, body: c.last })),
      gate("Wait for workflow.enable approval"),
    ],
    outputs: { approval_id: "uuid" },
    integrations: ["internal"], mcp: ["mikxx_workflows_get", "mikxx_workflows_get_config", "mikxx_approvals_get"], approvals: ["workflow.enable"],
  },
  {
    id: "MX-012", name: "Brand Contact Import", phase: 2, category: "onboarding",
    description: "Imports a small contact list row by row, recording consent only where a row carries evidence. Larger files go through the dashboard's approval-gated bulk import (contacts.bulk_import).",
    trigger: manual("Dashboard upload of contacts [{phone, name, email, consent_marketing, evidence}]"),
    inputs: { contacts: "array!" },
    flow: [
      code("Refuse files over max_rows", (c) => {
        const rows = list(c.input.contacts);
        if (rows.length > num(c.config.max_rows, 200)) block("contacts.bulk_import_required", { rows: rows.length });
        return { items: rows.filter((r: any) => r?.phone || r?.email) };
      }),
      each("contact row", (c) => list(c.last.items), sub("SW-016", "Upsert each contact; consent only with evidence", (c) => ({ ...obj(c.vars.item), source: "import" })), 100),
      code("Count imported and rejected rows", (c) => ({ imported: list(c.last).filter((r: any) => !r?.blocked).length, rejected: list(c.input.contacts).length - list(c.last).length + list(c.last).filter((r: any) => r?.blocked).length })),
    ],
    outputs: { imported: "integer", rejected: "integer" },
    integrations: ["internal"], mcp: ["mikxx_contacts_upsert", "mikxx_consent_record"], config: { max_rows: 200 },
  },
  {
    id: "MX-013", name: "Brand Go-Live Readiness Report", phase: 2, category: "onboarding",
    description: "Reports what still blocks a brand from live messaging: integration states, approved templates, KB size. It never reports an integration as verified unless the API says sandbox_verified or live.",
    trigger: manual(),
    flow: [
      call("integrationsList", "Integration states"),
      call("templatesList", "Template statuses"),
      call("kbList", "KB documents"),
      code("List blockers", (c) => {
        const blockers: string[] = [];
        for (const i of list(c.results.integrationsList)) if (!["sandbox_verified", "live"].includes(i?.state)) blockers.push(`${i?.provider}: ${i?.state ?? "unknown"}`);
        if (!list(c.results.templatesList).some((t: any) => t?.status === "APPROVED")) blockers.push("no approved template");
        if (list(c.results.kbList).length === 0) blockers.push("knowledge base is empty");
        return { ready: blockers.length === 0, blockers };
      }),
    ],
    outputs: { ready: "boolean", blockers: "array" },
    depends: ["MX-008"],
    integrations: ["internal"], mcp: ["mikxx_integrations_status", "mikxx_templates_list", "mikxx_kb_list"],
  },
  {
    id: "MX-014", name: "Brand Settings Digest", phase: 2, category: "onboarding",
    description: "Weekly digest of brand, workflow and integration changes from the audit log.",
    trigger: cron("0 8 * * 1"),
    flow: [
      sub("SW-011", "Audit entries for the week", () => ({ action: "", limit: 500 })),
      code("Keep settings changes from the last 7 days", (c) => {
        const items = list(c.last.items).filter((r: any) => /^(brand|workflow|integration|member)\./.test(String(r?.action)) && hoursSince(r?.created_at, c.now()) <= 168);
        return alert("Weekly settings changes", { total: items.length, by_action: countBy(items, (r: any) => r?.action) }, "low");
      }),
      notify("Send the digest"),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },

  // Phase 3 — Meta Business integration ------------------------------------------------
  {
    id: "MX-015", name: "Meta Connection Status Monitor", phase: 3, category: "meta",
    description: "Hourly check of WhatsApp, Meta Graph and Marketing integration states as recorded by the API's real integration tests; alerts on errors.",
    trigger: cron("0 * * * *"),
    flow: [
      call("integrationsList", "Integration states and last test results"),
      code("Find integrations in error or with a failed last test", (c) => {
        const failing = list(c.last).filter((i: any) => i?.state === "error" || i?.last_test_ok === false || i?.last_test?.ok === false);
        return { failing: failing.map((i: any) => i?.provider), ...alert("Integration failing", failing.map((i: any) => ({ provider: i?.provider, error: i?.last_error ?? i?.last_test?.error })), "high") };
      }),
      branch("any integration failing", (c) => c.last.failing.length > 0, notify("Alert admins")),
    ],
    integrations: ["internal", "whatsapp", "meta_graph", "meta_marketing"], mcp: ["mikxx_integrations_status"],
  },
  {
    id: "MX-016", name: "Token Expiry Watch", phase: 3, category: "meta",
    description: "Warns before stored Meta credentials expire, using the expiry metadata the API records (never the secret itself).",
    trigger: cron("0 7 * * *"),
    flow: [
      call("integrationsList", "Credential expiry metadata"),
      code("Find credentials expiring within warn_days", (c) => {
        const days = num(c.config.warn_days, 14);
        const expiring = list(c.last).filter((i: any) => i?.credential_expires_at && -hoursSince(i.credential_expires_at, c.now()) <= days * 24);
        return { expiring: expiring.map((i: any) => i?.provider), ...alert("Credential expiring", expiring.map((i: any) => ({ provider: i?.provider, expires_at: i?.credential_expires_at })), "high") };
      }),
      branch("expiring soon", (c) => c.last.expiring.length > 0, notify("Ask an admin to rotate the credential in the dashboard")),
    ],
    integrations: ["internal", "meta_graph"], mcp: ["mikxx_integrations_status"], config: { warn_days: 14 },
  },
  {
    id: "MX-017", name: "Sandbox Verification Tracker", phase: 3, category: "meta",
    description: "Tracks which integrations are not yet verified in sandbox and reminds admins to run the real test from the dashboard.",
    trigger: cron("0 10 * * 1-5"),
    flow: [
      call("integrationsList", "Integration states"),
      code("List integrations not yet sandbox_verified", (c) => {
        const pending = list(c.last).filter((i: any) => !["sandbox_verified", "live"].includes(i?.state)).map((i: any) => i?.provider);
        return { pending, ...alert("Integrations awaiting a real sandbox test", pending) };
      }),
      branch("any unverified", (c) => c.last.pending.length > 0, notify("Remind admins to run integration tests")),
    ],
    integrations: ["internal"], mcp: ["mikxx_integrations_status"],
  },
  {
    id: "MX-018", name: "Live Activation Request Reminder", phase: 3, category: "meta",
    description: "Reminds approvers about pending integration.activate_live requests before they expire. It cannot approve anything.",
    trigger: cron("0 */4 * * *"),
    flow: [
      call("approvalsList", "Pending integration approvals", () => ({ query: { status: "pending", category: "integration" } })),
      code("Pick requests expiring within remind_hours", (c) => {
        const soon = list(c.last).filter((a: any) => -hoursSince(a?.expires_at, c.now()) <= num(c.config.remind_hours, 12));
        return { soon: soon.length, ...alert("Live activation requests expiring", soon.map((a: any) => ({ id: a?.id, action: a?.action, expires_at: a?.expires_at })), "high") };
      }),
      branch("any expiring", (c) => c.last.soon > 0, notify("Remind approvers")),
    ],
    depends: ["MX-017"],
    integrations: ["internal"], mcp: ["mikxx_approvals_list"], config: { remind_hours: 12 },
  },
  {
    id: "MX-019", name: "Meta Webhook Delivery Monitor", phase: 3, category: "meta",
    description: "Alerts when no inbound Meta webhook activity was recorded for a brand with live messaging during business hours.",
    trigger: cron("*/30 9-21 * * *"),
    flow: [
      call("analytics", "Recent inbound message activity"),
      code("Detect silence longer than max_silence_minutes", (c) => {
        const last = c.last?.messages?.last_inbound_at ?? c.last?.last_inbound_at;
        const silent = last ? hoursSince(last, c.now()) * 60 > num(c.config.max_silence_minutes, 120) : false;
        return { silent, ...alert("No inbound webhook activity", { last_inbound_at: last ?? null }, "high") };
      }),
      branch("silent", (c) => c.last.silent === true, notify("Alert: check the webhook subscription in Meta")),
    ],
    integrations: ["internal", "whatsapp"], mcp: ["mikxx_analytics_summary"], config: { max_silence_minutes: 120 },
  },
  {
    id: "MX-020", name: "Page and Instagram Account Health", phase: 3, category: "meta",
    description: "Daily read of the Meta Graph integration state and recent publish failures.",
    trigger: cron("0 8 * * *"),
    flow: [
      call("integrationsList", "Meta Graph integration state"),
      call("socialList", "Recent failed posts", () => ({ query: { status: "failed" } })),
      code("Summarise account health", (c) => {
        const graph = list(c.results.integrationsList).find((i: any) => i?.provider === "meta_graph");
        return { state: graph?.state ?? "unknown", failed_posts: list(c.results.socialList).length };
      }),
    ],
    integrations: ["internal", "meta_graph"], mcp: ["mikxx_integrations_status", "mikxx_social_list_posts"],
  },
  {
    id: "MX-021", name: "Meta Permission Change Alert", phase: 3, category: "meta",
    description: "When an integration test reports missing permissions, notifies admins with the scopes to re-grant.",
    trigger: event("integration.test_failed"),
    inputs: { provider: "string!", missing_scopes: "string[]" },
    flow: [
      call("integrationsList", "Confirm current state"),
      code("Build the re-grant instructions", (c) => {
        const scopes = list(c.input.missing_scopes);
        if (scopes.length === 0) done("no missing scopes reported");
        return alert(`${c.input.provider}: permissions missing`, `Re-connect ${c.input.provider} in the dashboard and grant: ${scopes.join(", ")}`, "high");
      }),
      notify("Notify admins"),
    ],
    integrations: ["internal", "meta_graph"], mcp: ["mikxx_integrations_status"],
  },

  // Phase 4 — WhatsApp setup --------------------------------------------------------------
  {
    id: "MX-022", name: "Template Status Watch", phase: 4, category: "whatsapp",
    description: "Pulls template review statuses from Meta (through the API) every hour and warns about rejected or paused templates.",
    trigger: cron("20 * * * *"),
    flow: [
      sub("SW-012", "Sync and list template statuses"),
      code("Prepare the warning", (c) => ({ ...c.last, ...alert("Templates not approved", list(c.last?.changed)) })),
      branch("any template not approved", (c) => list(c.last.changed).length > 0, notify("Warn template owners")),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_templates_sync", "mikxx_templates_list"],
  },
  {
    id: "MX-023", name: "Template Draft and Submit", phase: 4, category: "whatsapp",
    description: "Creates a template draft and requests submission to Meta review. Submission is approval-gated (template.submit).",
    trigger: manual("Template name, category, language and components"),
    inputs: { name: "string!", category: "enum:MARKETING|UTILITY|AUTHENTICATION", language: "string!", components: "array!" },
    flow: [
      code("Validate the template name and body", (c) => {
        if (!/^[a-z0-9_]{1,512}$/.test(String(c.input.name))) block("template.invalid_name");
        if (list(c.input.components).length === 0) block("template.no_components");
        return { name: c.input.name, category: c.input.category ?? "UTILITY", language: c.input.language, components: c.input.components };
      }),
      call("templatesCreate", "Create the local DRAFT"),
      call("templateSubmit", "Request submission (approval-gated)", (c) => ({ params: { id: c.results.templatesCreate?.id }, body: {} })),
      gate("Wait for template.submit approval"),
    ],
    depends: ["MX-022"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_templates_create", "mikxx_templates_submit", "mikxx_approvals_get"], approvals: ["template.submit"],
  },
  {
    id: "MX-024", name: "Template Rejection Handler", phase: 4, category: "whatsapp",
    description: "When a template is rejected or paused, pauses scheduled campaigns that use it and opens an inbox item with the reason.",
    trigger: event("template.status_changed"),
    inputs: { template_id: "uuid!", status: "string!", reason: "string" },
    flow: [
      code("Continue only for REJECTED or PAUSED", (c) => (["REJECTED", "PAUSED", "DISABLED"].includes(String(c.input.status)) ? c.input : done("template status is fine"))),
      call("campaignsList", "Campaigns using the template", (c) => ({ query: { template_id: c.input.template_id } })),
      code("Pick scheduled or running campaigns", (c) => list(c.last).filter((x: any) => ["scheduled", "running", "draft"].includes(x?.status)).map((x: any) => x?.id).filter(Boolean)),
      each("affected campaign", (c) => c.last, call("campaignPause", "Pause it (immediate, always allowed)", (c) => ({ params: { id: c.vars.item }, body: {} }))),
      code("Prepare the inbox item", (c) => alert("Template rejected", { template_id: c.input.template_id, status: c.input.status, reason: c.input.reason, paused: list(c.last).length }, "high")),
      notify("Escalate with the rejection reason"),
    ],
    depends: ["MX-022"],
    integrations: ["internal", "whatsapp"], mcp: ["mikxx_campaigns_list", "mikxx_campaigns_pause", "mikxx_escalations_create"],
  },
  {
    id: "MX-025", name: "Test Recipient Smoke Send", phase: 4, category: "whatsapp",
    description: "Sends one approved template to a registered sandbox test recipient. The API refuses any other recipient while the integration is in sandbox.",
    trigger: manual("Choose a test contact and template"),
    inputs: { contactId: "uuid!", template_id: "uuid!" },
    flow: [
      sub("SW-005", "Check consent for the transactional purpose", (c) => ({ contactId: c.input.contactId, purpose: "transactional" })),
      code("Stop when the contact may not be messaged", (c) => (c.last.allowed ? c.last : block(`consent.${c.last.reason}`))),
      sub("SW-006", "Send through the policy-checked API", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "transactional", template_id: c.input.template_id })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send"],
  },
  {
    id: "MX-026", name: "Quality Rating Watch", phase: 4, category: "whatsapp",
    description: "Watches the phone number quality rating and block/opt-out signals and recommends pausing marketing when quality drops.",
    trigger: cron("0 */6 * * *"),
    flow: [
      call("integrationsList", "Phone number quality rating"),
      call("analytics", "Blocks and opt-outs in the period"),
      code("Detect a quality drop", (c) => {
        const wa = list(c.results.integrationsList).find((i: any) => i?.provider === "whatsapp");
        const rating = String(wa?.quality_rating ?? "UNKNOWN").toUpperCase();
        const optOuts = num(c.results.analytics?.consent?.opt_outs);
        const low = rating === "RED" || rating === "LOW" || optOuts > num(c.config.max_opt_outs, 50);
        return { low, rating, opt_outs: optOuts, ...alert("WhatsApp quality is low: consider pausing marketing", { rating, opt_outs: optOuts }, "high") };
      }),
      branch("quality is low", (c) => c.last.low === true, notify("Recommend pausing marketing")),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_integrations_status", "mikxx_analytics_summary"], config: { max_opt_outs: 50 },
  },
  {
    id: "MX-027", name: "Opt-In Keyword Confirmation", phase: 4, category: "whatsapp",
    description: "When a contact sends the opt-in keyword, records granted marketing consent with the message as evidence and confirms in the open session window.",
    trigger: event("message.inbound"),
    inputs: { contactId: "uuid!", message_id: "uuid!", conversation_id: "uuid!", text: "string" },
    flow: [
      code("Continue only for an opt-in keyword", (c) => {
        const words = list<string>(c.config.keywords).map((k) => String(k).toUpperCase());
        return words.includes(String(c.input.text ?? "").trim().toUpperCase()) ? c.input : done("not an opt-in keyword");
      }),
      branch("consent not yet recorded by the API", (c) => c.input.consent_recorded !== true, call("consent", "Record granted marketing consent with message evidence", (c) => ({
        params: { id: c.input.contactId },
        body: { channel: "whatsapp", purpose: "marketing", status: "granted", source: "keyword", evidence: { message_id: c.input.message_id, text: c.input.text } },
      }))),
      call("conversationReply", "Confirm the opt-in (session message, policy-checked)", (c) => ({ params: { id: c.input.conversation_id }, body: { text: String(c.config.confirmation_text) } })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_consent_record", "mikxx_conversations_reply"],
    config: { keywords: ["START", "YES"], confirmation_text: "Thanks! You are subscribed. Reply STOP any time to unsubscribe." },
  },
  {
    id: "MX-028", name: "Messaging Limit Monitor", phase: 4, category: "whatsapp",
    description: "Tracks business-initiated conversation volume against the number's messaging tier and alerts near the cap.",
    trigger: cron("0 * * * *"),
    flow: [
      call("integrationsList", "Messaging tier"),
      call("analytics", "Business-initiated conversations in 24h"),
      code("Compare usage with the tier", (c) => {
        const wa = list(c.results.integrationsList).find((i: any) => i?.provider === "whatsapp");
        const tier = num(wa?.messaging_limit, 250);
        const used = num(c.results.analytics?.messages?.business_initiated_24h);
        const ratio = tier > 0 ? used / tier : 0;
        return { ratio, used, tier, ...alert("Messaging limit nearly reached", { used, tier }, "high") };
      }),
      branch("above the warning ratio", (c) => c.last.ratio > num(c.config.warn_ratio, 0.8), notify("Alert admins")),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_analytics_summary"], config: { warn_ratio: 0.8 },
  },

  // Phase 5 — Webhook management ------------------------------------------------------------
  {
    id: "MX-029", name: "Inbound Message Router", phase: 5, category: "webhooks",
    description: "Handles every inbound message event (already signature-verified and de-duplicated by the API): stop keywords opt the contact out at once; everything else is classified for the support and lead workflows.",
    trigger: event("message.inbound"),
    inputs: { conversation_id: "uuid!", contactId: "uuid!", text: "string", message_id: "uuid!" },
    flow: [
      code("Classify: stop keyword, opt-in keyword or support", (c) => {
        const text = String(c.input.text ?? "").trim().toUpperCase();
        const route = list<string>(c.config.stop_keywords).includes(text) ? "opt_out" : ["START", "YES"].includes(text) ? "opt_in" : "support";
        return { route, contactId: c.input.contactId };
      }),
      branch("stop keyword not yet applied by the API", (c) => c.last.route === "opt_out" && c.input.consent_recorded !== true, call("optOut", "Global opt-out", (c) => ({ params: { id: c.input.contactId }, body: { source: "keyword", message_id: c.input.message_id } }))),
      code("Return the route", (c) => ({ route: c.results["0"].route })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_contacts_opt_out"], config: { stop_keywords: ["STOP", "UNSUBSCRIBE"] },
  },
  {
    id: "MX-030", name: "Delivery Status Reconciler", phase: 5, category: "webhooks",
    description: "Re-reads recent messages still in sent state and reports stuck deliveries.",
    trigger: cron("*/15 * * * *"),
    inputs: { message_ids: "string[]" },
    flow: [
      code("Pick message ids to check", (c) => {
        const ids = list<string>(c.input.message_ids).slice(0, num(c.config.max_checks, 50));
        if (ids.length === 0) done("no messages to reconcile");
        return ids;
      }),
      each("message", (c) => c.last, call("messageGet", "Read delivery status", (c) => ({ params: { id: c.vars.item } }))),
      code("List messages stuck in sent state", (c) => ({ stuck: list(c.last).filter((m: any) => m?.status === "sent" && hoursSince(m?.sent_at ?? m?.created_at, c.now()) > 1).map((m: any) => m?.id) })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_conversations_list"], config: { max_checks: 50 },
  },
  {
    id: "MX-031", name: "Failed Message Retry Planner", phase: 5, category: "webhooks",
    description: "Retries only transient delivery failures inside the session window; policy refusals and user blocks are never retried.",
    trigger: event("message.failed"),
    inputs: { message_id: "uuid!" },
    flow: [
      call("messageGet", "Load the failed message and error code", (c) => ({ params: { id: c.input.message_id } })),
      code("Classify the error", (c) => {
        const m = obj(c.last);
        const code = String(m.error_code ?? m.error?.code ?? "");
        const transient = ["131000", "131016", "130429", "rate_limit", "timeout"].includes(code);
        const retries = num(m.retry_count, 0);
        return { retry: transient && retries < num(c.config.max_retries, 1) && m.kind === "session", contactId: m.contact_id, text: m.text, error_code: code };
      }),
      branch("transient error, retry allowed", (c) => c.last.retry === true, sub("SW-006", "Resend through the policy-checked API", (c) => ({ contactId: c.last.contactId, kind: "session", purpose: "support", text: c.last.text }))),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send"], config: { max_retries: 1 },
  },
  {
    id: "MX-032", name: "Webhook Dead-Letter Review", phase: 5, category: "webhooks",
    description: "Daily review of webhook events the API could not route or verify, surfaced through the audit log.",
    trigger: cron("30 6 * * *"),
    flow: [
      sub("SW-011", "Audit entries webhook.*", () => ({ action: "webhook.", limit: 500 })),
      code("Group by reason", (c) => {
        const items = list(c.last.items).filter((r: any) => /unrouted|invalid|failed/.test(String(r?.action)));
        return { count: items.length, ...alert("Webhook dead letters", countBy(items, (r: any) => r?.action)) };
      }),
      branch("any dead letters", (c) => c.last.count > 0, notify("Report to admins")),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },
  {
    id: "MX-033", name: "Lead Ads Webhook Intake", phase: 5, category: "webhooks",
    description: "Creates a lead from a Lead Ads event the API received; marketing consent is recorded only when the form carried an explicit consent question.",
    trigger: event("leadgen.received"),
    inputs: { lead_id: "uuid", form_id: "string", fields: "object", consent_marketing: "boolean" },
    flow: [
      code("Map form fields to the lead; attach consent only for an explicit opt-in answer", (c) => {
        if (c.input.lead_id) done("lead already stored by the API's Lead Ads intake");
        const f = obj(c.input.fields);
        const phone = f.phone_number ?? f.phone;
        const email = f.email;
        if (!phone && !email) block("lead.no_contact_details");
        const consent = c.input.consent_marketing === true ? { marketing: true, evidence: { form_id: c.input.form_id, leadgen_id: c.input.leadgen_id ?? null } } : undefined;
        return { source: "lead_ads", contact: { phone, email, name: f.full_name ?? f.name }, payload: { form_id: c.input.form_id, fields: f }, consent };
      }),
      call("leadsCreate", "Create the lead (API normalises phone and records consent with evidence)"),
    ],
    outputs: { lead_id: "uuid" },
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_leads_create"],
  },
  {
    id: "MX-034", name: "Page Comment Event Handler", phase: 5, category: "webhooks",
    description: "Classifies Facebook/Instagram comments and opens an escalation for complaints.",
    trigger: event("comment.received"),
    inputs: { post_id: "string!", comment_id: "string!", text: "string" },
    flow: [
      code("Classify the comment: question, complaint, spam or other", (c) => {
        const t = String(c.input.text ?? "").toLowerCase();
        const kind = /refund|worst|broken|complain|scam|not received/.test(t) ? "complaint" : /http|free money|crypto/.test(t) ? "spam" : t.includes("?") ? "question" : "other";
        return { kind, comment_id: c.input.comment_id };
      }),
      branch("complaint", (c) => c.last.kind === "complaint", call("escalationsCreate", "Open an escalation for a human", (c) => ({ body: { reason: "public_complaint", priority: "high", title: "Complaint in a comment", message: c.input.text, external_ref: c.input.comment_id } }))),
      code("Return the classification", (c) => ({ kind: c.results["0"].kind })),
    ],
    integrations: ["meta_graph", "internal"], mcp: ["mikxx_escalations_create"],
  },
  {
    id: "MX-035", name: "Webhook Event Replay", phase: 5, category: "webhooks",
    description: "Admin-triggered list of conversations active since an outage, so their inbound events can be re-dispatched by the API with their original idempotency keys.",
    trigger: manual("Choose a time range"),
    inputs: { since: "date-time!" },
    flow: [
      call("conversationsList", "Conversations with activity", () => ({ query: { status: "open" } })),
      code("Select conversations active since the outage", (c) => {
        const since = new Date(String(c.input.since)).getTime();
        const ids = list(c.last).filter((x: any) => new Date(x?.last_message_at ?? x?.updated_at ?? 0).getTime() >= since).map((x: any) => x?.id);
        return { conversation_ids: ids, count: ids.length };
      }),
    ],
    depends: ["MX-029"],
    integrations: ["internal"], mcp: ["mikxx_conversations_list"],
  },

  // Phase 6 — Claude MCP connection --------------------------------------------------------
  {
    id: "MX-036", name: "MCP Tool Call Audit Digest", phase: 6, category: "mcp",
    description: "Daily digest of MCP tool calls per brand from the audit log, highlighting denied calls.",
    trigger: cron("0 7 * * *"),
    flow: [
      sub("SW-011", "Audit entries mcp.*", () => ({ action: "mcp.", limit: 500 })),
      code("Group by tool and outcome", (c) => {
        const items = list(c.last.items);
        const denied = items.filter((r: any) => /denied|refused/.test(String(r?.action ?? r?.outcome)));
        return alert("MCP activity", { total: items.length, denied: denied.length, by_action: c.last.by_action }, denied.length ? "high" : "low");
      }),
      notify("Send the digest"),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },
  {
    id: "MX-037", name: "MCP Approval Request Watcher", phase: 6, category: "mcp",
    description: "Lists approval requests created by MCP clients that are still pending and nudges approvers.",
    trigger: cron("0 */2 * * *"),
    flow: [
      call("approvalsList", "Pending approvals", () => ({ query: { status: "pending" } })),
      code("Keep requests made by an MCP client", (c) => {
        const mine = list(c.last).filter((a: any) => a?.requested_by_kind === "mcp" || String(a?.requested_via ?? "").includes("mcp"));
        return { count: mine.length, ...alert("Approvals requested through Claude are waiting", mine.map((a: any) => ({ id: a?.id, action: a?.action }))) };
      }),
      branch("any waiting", (c) => c.last.count > 0, notify("Nudge approvers")),
    ],
    integrations: ["internal"], mcp: ["mikxx_approvals_list"],
  },
  {
    id: "MX-038", name: "MCP Key Usage Review", phase: 6, category: "mcp",
    description: "Monthly review of API-key activity in the audit log; flags keys idle for idle_days so a person can revoke them in the dashboard.",
    trigger: cron("0 9 2 * *"),
    flow: [
      sub("SW-011", "Audit entries with key usage", () => ({ action: "", limit: 500 })),
      code("Find keys not seen recently", (c) => {
        const lastSeen: Record<string, string> = {};
        for (const r of list(c.last.items)) {
          const k = r?.api_key_id ?? r?.actor_key_id;
          if (k && (!lastSeen[k] || r.created_at > lastSeen[k]!)) lastSeen[k] = r.created_at;
        }
        const idle = Object.entries(lastSeen).filter(([, at]) => hoursSince(at, c.now()) > num(c.config.idle_days, 30) * 24).map(([k]) => k);
        return { idle, ...alert("Idle API keys", idle) };
      }),
      branch("idle keys found", (c) => c.last.idle.length > 0, notify("Ask an admin to review keys")),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"], config: { idle_days: 30 },
  },
  {
    id: "MX-039", name: "Claude Availability Check", phase: 6, category: "mcp",
    description: "Checks the ai_available flag and the last Anthropic integration test; when AI is down, support falls back to the human queue.",
    trigger: cron("*/10 * * * *"),
    flow: [
      call("ready", "ai_available flag"),
      call("integrationsList", "Anthropic integration state"),
      code("Decide whether AI replies are available", (c) => {
        const a = list(c.results.integrationsList).find((i: any) => i?.provider === "anthropic");
        const ai_available = c.results.ready?.ai_available !== false && a?.state !== "error";
        return { ai_available, ...alert("Claude unavailable: replies go to humans", { state: a?.state ?? "unknown" }, "high") };
      }),
      branch("AI unavailable", (c) => c.last.ai_available === false, notify("Tell admins replies go to humans")),
    ],
    integrations: ["anthropic", "internal"], mcp: ["mikxx_integrations_status"],
  },
  {
    id: "MX-040", name: "MCP Draft Reply Assist", phase: 6, category: "mcp",
    description: "Run by an MCP client to get a KB-grounded draft for a conversation. Returns the draft; a person or a policy-checked reply sends it.",
    trigger: manual("Run by an MCP client with {conversation_id}"),
    inputs: { conversation_id: "uuid!" },
    flow: [sub("SW-009", "Generate the draft", (c) => ({ conversation_id: c.input.conversation_id }))],
    outputs: { reply: "string", confidence: "number" },
    integrations: ["anthropic", "internal"], mcp: ["mikxx_support_draft_reply", "mikxx_kb_search"],
  },
  {
    id: "MX-041", name: "MCP Knowledge Lookup Relay", phase: 6, category: "mcp",
    description: "KB search for automation clients with a result limit.",
    trigger: manual("Run by an MCP client with {q}"),
    inputs: { q: "string!" },
    flow: [
      call("kbSearch", "Search the KB", (c) => ({ query: { q: c.input.q } })),
      code("Trim to max_results", (c) => ({ results: list(c.last).slice(0, num(c.config.max_results, 5)) })),
    ],
    integrations: ["internal"], mcp: ["mikxx_kb_search"], config: { max_results: 5 },
  },
  {
    id: "MX-042", name: "MCP Action Approval Bridge", phase: 6, category: "mcp",
    description: "When an approval requested through MCP is decided, reports the outcome back to the requesting conversation's inbox.",
    trigger: event("approval.decided"),
    inputs: { approval_id: "uuid!", status: "string" },
    flow: [
      call("approvalGet", "Load the decided approval", (c) => ({ params: { id: c.input.approval_id } })),
      code("Format the outcome for the requester", (c) => {
        const a = obj(c.last);
        if (a.requested_by_kind && a.requested_by_kind !== "mcp") done("not an MCP request");
        return alert(`Approval ${a.status ?? c.input.status}: ${a.action ?? "action"}`, { approval_id: a.id ?? c.input.approval_id, status: a.status ?? c.input.status, result: a.result ?? null });
      }),
      notify("Report the outcome"),
    ],
    depends: ["MX-037"],
    integrations: ["internal"], mcp: ["mikxx_approvals_get", "mikxx_approvals_cancel"],
  },
];
