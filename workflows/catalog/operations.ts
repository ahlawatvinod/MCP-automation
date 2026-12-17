import { branch, call, code, cron, type Def, each, event, manual, sub, webhook } from "./dsl.ts";
import { alert, block, countBy, done, hoursSince, list, num, obj } from "./lib.ts";

const notify = (purpose: string) => sub("SW-008", purpose);
const ok = (v: unknown) => v === true || v === "ok" || obj(v).ok === true;

/** Phases 14-17: superadmin dashboard/ops, security and compliance, testing and monitoring, production launch. */
export const OPERATIONS: Def[] = [
  // Phase 14 — Superadmin dashboard / ops ---------------------------------------------------
  {
    id: "MX-095", name: "Daily Brand Digest", phase: 14, category: "ops",
    description: "Morning digest per brand: messages, consent changes, leads, campaigns, ad spend, open escalations and pending approvals.",
    trigger: cron("0 8 * * *"),
    flow: [
      call("analytics", "Summary for the last 24 hours"),
      call("approvalsList", "Pending approvals", () => ({ query: { status: "pending" } })),
      call("escalationsList", "Open escalations", () => ({ query: { status: "open" } })),
      code("Format the digest", (c) =>
        alert("Daily brand digest", { summary: obj(c.results.analytics), pending_approvals: list(c.results.approvalsList).length, open_escalations: list(c.results.escalationsList).length }, "low"),
      ),
      notify("Send to admins"),
    ],
    integrations: ["internal"], mcp: ["mikxx_analytics_summary", "mikxx_approvals_list", "mikxx_escalations_list"],
  },
  {
    id: "MX-096", name: "Pending Approval Reminder", phase: 14, category: "ops",
    description: "Reminds approvers about pending requests older than remind_after_hours. It only reminds; decisions happen in the dashboard.",
    trigger: cron("0 9,14,18 * * *"),
    flow: [
      call("approvalsList", "Pending approvals", () => ({ query: { status: "pending" } })),
      code("Pick old requests", (c) => {
        const old = list(c.last).filter((a: any) => hoursSince(a?.created_at, c.now()) > num(c.config.remind_after_hours, 4));
        return { count: old.length, ...alert("Approvals waiting for a decision", old.map((a: any) => ({ id: a?.id, action: a?.action, created_at: a?.created_at }))) };
      }),
      branch("any to remind", (c) => c.last.count > 0, notify("Remind approvers")),
    ],
    integrations: ["internal"], mcp: ["mikxx_approvals_list"], config: { remind_after_hours: 4 },
  },
  {
    id: "MX-097", name: "Approval Expiry Sweep Report", phase: 14, category: "ops",
    description: "Reports approvals that expired undecided in the last day so requesters can resubmit.",
    trigger: cron("0 7 * * *"),
    flow: [
      call("approvalsList", "Expired approvals", () => ({ query: { status: "expired" } })),
      code("Group yesterday's expiries by action", (c) => {
        const recent = list(c.last).filter((a: any) => hoursSince(a?.expires_at ?? a?.updated_at, c.now()) <= 24);
        return { count: recent.length, ...alert("Approvals expired undecided", countBy(recent, (a: any) => a?.action), "low") };
      }),
      branch("any expired", (c) => c.last.count > 0, notify("Report")),
    ],
    integrations: ["internal"], mcp: ["mikxx_approvals_list"],
  },
  {
    id: "MX-098", name: "Integration Matrix Report", phase: 14, category: "ops",
    description: "Weekly matrix of integration states (disabled / sandbox / sandbox_verified / live) with the last real test result, never inferred.",
    trigger: cron("0 8 * * 1"),
    flow: [
      call("integrationsList", "States and last test results"),
      code("Build the matrix", (c) =>
        alert("Integration matrix", list(c.last).map((i: any) => ({ provider: i?.provider, state: i?.state ?? "unknown", last_test_at: i?.last_test_at ?? null, last_test_ok: i?.last_test_ok ?? null })), "low"),
      ),
      notify("Share the matrix"),
    ],
    integrations: ["internal"], mcp: ["mikxx_integrations_status"],
  },
  {
    id: "MX-099", name: "Workflow Failure Dashboard Feed", phase: 14, category: "ops",
    description: "Every 15 minutes, collects runs that failed in that window and opens one inbox item listing the failing workflows.",
    trigger: cron("*/15 * * * *"),
    flow: [
      call("runsList", "Failed runs", () => ({ query: { status: "failed" } })),
      code("Group the new failures by workflow", (c) => {
        const fresh = list(c.last).filter((r: any) => hoursSince(r?.finished_at ?? r?.updated_at ?? r?.created_at, c.now()) * 60 <= 15);
        const groups = countBy(fresh, (r: any) => r?.workflow_id);
        return { groups: Object.keys(groups).length, ...alert("Workflows failing", groups, "high") };
      }),
      branch("new failures", (c) => c.last.groups > 0, notify("Open an inbox item")),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflow_runs_list"],
  },
  {
    id: "MX-100", name: "Brand Usage Metering", phase: 14, category: "ops",
    description: "Monthly usage per brand (messages by category, AI drafts, workflow runs) for billing review.",
    trigger: cron("0 1 1 * *"),
    flow: [
      call("analytics", "Monthly totals", () => ({ query: { period: "month" } })),
      call("runsList", "Runs", () => ({ query: { limit: 200 } })),
      code("Compute usage lines", (c) => {
        const a = obj(c.results.analytics);
        const runs = list(c.results.runsList).filter((r: any) => hoursSince(r?.created_at, c.now()) <= 31 * 24);
        return { usage: { messages: obj(a.messages), ai_drafts: num(a.messages?.ai_replies), workflow_runs: runs.length, runs_by_status: countBy(runs, (r: any) => r?.status) } };
      }),
    ],
    outputs: { usage: "object" },
    integrations: ["internal"], mcp: ["mikxx_analytics_summary", "mikxx_workflow_runs_list"],
  },
  {
    id: "MX-101", name: "Weekly Executive Summary", phase: 14, category: "ops",
    description: "One-page weekly summary combining support, campaigns, leads, ads and pipeline.",
    trigger: cron("0 7 * * 1"),
    flow: [
      call("analytics", "Weekly summary", () => ({ query: { period: "week" } })),
      call("pipeline", "Pipeline counts"),
      code("Write the summary", (c) => {
        const a = obj(c.results.analytics);
        const lines = [
          `Messages: ${num(a.messages?.total)}`,
          `New leads: ${num(a.leads?.new)}`,
          `Campaigns sent: ${num(a.campaigns?.completed)}`,
          `Ad spend (minor units): ${num(a.ads?.spend_minor)}`,
          `Open escalations: ${num(a.escalations?.open)}`,
        ];
        return alert("Weekly executive summary", `${lines.join("\n")}\nPipeline: ${JSON.stringify(c.results.pipeline ?? {})}`, "low");
      }),
      notify("Send to brand owners"),
    ],
    depends: ["MX-095"],
    integrations: ["internal"], mcp: ["mikxx_analytics_summary", "mikxx_crm_pipeline"],
  },

  // Phase 15 — Security and compliance ----------------------------------------------------------
  {
    id: "MX-102", name: "Opt-Out Compliance Audit", phase: 15, category: "security",
    description: "Checks that no marketing message was sent to a contact after their opt-out, from the audit log. Any hit is escalated as urgent.",
    trigger: cron("0 4 * * *"),
    flow: [
      sub("SW-011", "Audit entries for consent and sends", () => ({ action: "", limit: 500 })),
      code("Find marketing sends after an opt-out", (c) => {
        const optedOut: Record<string, number> = {};
        const items = list(c.last.items);
        for (const r of items) if (/opt_out/.test(String(r?.action)) && r?.target_id) optedOut[r.target_id] = Math.min(optedOut[r.target_id] ?? Infinity, new Date(r.created_at).getTime());
        const violations = items.filter(
          (r: any) => /message\.sent/.test(String(r?.action)) && r?.details?.purpose === "marketing" && optedOut[r?.details?.contact_id] !== undefined && new Date(r.created_at).getTime() > optedOut[r.details.contact_id]!,
        );
        return { violations: violations.length, ...alert("Marketing sent after opt-out", violations.slice(0, 20).map((v: any) => v?.id), "urgent") };
      }),
      branch("violations found", (c) => c.last.violations > 0, notify("Escalate urgently")),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },
  {
    id: "MX-103", name: "Data Subject Erasure Request", phase: 15, category: "security",
    description: "Receives an erasure or export request, opts the contact out at once, and routes the deletion or export to a person (contacts.delete and contacts.export are approved by people in the dashboard).",
    trigger: webhook("Privacy form sends {phone or email, request: erase|export} to the run endpoint"),
    inputs: { phone: "string", email: "string", request: "enum:erase|export" },
    flow: [
      code("Need an identifier", (c) => (c.input.phone || c.input.email ? c.input : block("privacy.no_identifier"))),
      call("contactsList", "Find the contact", (c) => ({ query: { phone: c.input.phone, email: c.input.email } })),
      code("Stop when no contact matches", (c) => list(c.last)[0] ?? done("no matching contact")),
      call("optOut", "Stop all marketing immediately", (c) => ({ params: { id: c.last.id }, body: { source: "privacy_request" } })),
      call("escalationsCreate", "Open a privacy request for a person with the deadline", (c) => ({
        body: {
          title: `Privacy request: ${c.input.request ?? "erase"}`,
          priority: "high",
          contact_id: c.results["2"].id,
          reason: "privacy_request",
          message: `Respond by ${new Date(c.now().getTime() + num(c.config.response_days, 30) * 86_400_000).toISOString().slice(0, 10)}`,
        },
      })),
    ],
    integrations: ["internal"], mcp: ["mikxx_contacts_search", "mikxx_contacts_opt_out", "mikxx_escalations_create"], config: { response_days: 30 },
  },
  {
    id: "MX-104", name: "Consent Evidence Recorder", phase: 15, category: "security",
    description: "Records consent with evidence from external opt-in sources (signed forms, checkout boxes). Requests without evidence are refused.",
    trigger: webhook("External system sends {contactId, purpose, status, source, evidence} to the run endpoint"),
    inputs: { contactId: "uuid!", purpose: "enum:marketing|transactional|support", status: "enum:granted|revoked", source: "string", evidence: "object!" },
    flow: [
      code("Refuse requests without evidence", (c) => {
        if (Object.keys(obj(c.input.evidence)).length === 0) block("consent.no_evidence");
        return { channel: "whatsapp", purpose: c.input.purpose ?? "marketing", status: c.input.status ?? "granted", source: c.input.source ?? "external", evidence: c.input.evidence };
      }),
      call("consent", "Append the consent record", (c) => ({ params: { id: c.input.contactId } })),
    ],
    integrations: ["internal"], mcp: ["mikxx_consent_record"],
  },
  {
    id: "MX-105", name: "Suspicious Activity Monitor", phase: 15, category: "security",
    description: "Flags bursts of denied requests or login failures in the audit log.",
    trigger: cron("*/15 * * * *"),
    flow: [
      sub("SW-011", "Recent audit entries", () => ({ action: "", limit: 500 })),
      code("Detect bursts above thresholds", (c) => {
        const recent = list(c.last.items).filter((r: any) => hoursSince(r?.created_at, c.now()) * 60 <= 15);
        const denied = recent.filter((r: any) => /denied|refused|failed_login|auth\.fail/.test(String(r?.action)));
        const byActor = countBy(denied, (r: any) => r?.actor_id ?? r?.ip);
        const alerts = Object.entries(byActor).filter(([, n]) => n > num(c.config.max_denied_per_actor, 20));
        return { alerts: alerts.length + (denied.length > num(c.config.max_denied_per_15m, 50) ? 1 : 0), ...alert("Suspicious activity", { denied: denied.length, actors: alerts }, "urgent") };
      }),
      branch("suspicious", (c) => c.last.alerts > 0, notify("Alert admins")),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"], config: { max_denied_per_15m: 50, max_denied_per_actor: 20 },
  },
  {
    id: "MX-106", name: "Access Review Report", phase: 15, category: "security",
    description: "Quarterly report of members, roles and API keys seen in the audit log, for sign-off.",
    trigger: cron("0 9 1 1,4,7,10 *"),
    flow: [
      call("membersGet", "Members and roles"),
      sub("SW-011", "Audit entries for the quarter", () => ({ action: "", limit: 500 })),
      code("Build the review", (c) => {
        const keys = new Set(list(c.last.items).map((r: any) => r?.api_key_id).filter(Boolean));
        return alert("Quarterly access review: please sign off", { members: list(c.results.membersGet).map((m: any) => ({ email: m?.email, role: m?.role })), api_keys_in_use: keys.size }, "normal");
      }),
      notify("Request sign-off"),
    ],
    depends: ["MX-010"],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },
  {
    id: "MX-107", name: "Policy Block Analyzer", phase: 15, category: "security",
    description: "Weekly breakdown of policy refusals (no consent, window closed, template not approved, rate limit, sandbox recipient) to fix root causes.",
    trigger: cron("0 6 * * 1"),
    flow: [
      sub("SW-011", "Audit entries policy.*", () => ({ action: "policy.", limit: 500 })),
      code("Group by policy code", (c) => alert("Policy refusals this week", countBy(list(c.last.items).filter((r: any) => hoursSince(r?.created_at, c.now()) <= 168), (r: any) => r?.details?.code ?? r?.action), "low")),
      notify("Report"),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"],
  },
  {
    id: "MX-108", name: "Marketing Frequency Cap Report", phase: 15, category: "security",
    description: "Reports contacts who received more marketing messages in a week than the brand's cap.",
    trigger: cron("0 6 * * 0"),
    flow: [
      sub("SW-011", "Audit entries message.sent", () => ({ action: "message.sent", limit: 500 })),
      code("Find contacts above the cap", (c) => {
        const sends = list(c.last.items).filter((r: any) => r?.details?.purpose === "marketing" && hoursSince(r?.created_at, c.now()) <= 168);
        const per = countBy(sends, (r: any) => r?.details?.contact_id);
        const over = Object.entries(per).filter(([, n]) => n > num(c.config.weekly_cap, 2));
        return { over: over.length, ...alert("Contacts above the weekly marketing cap", over.slice(0, 50), "high") };
      }),
      branch("any over the cap", (c) => c.last.over > 0, notify("Report")),
    ],
    integrations: ["internal"], mcp: ["mikxx_audit_query"], config: { weekly_cap: 2 },
  },

  // Phase 16 — Testing and monitoring -------------------------------------------------------------
  {
    id: "MX-109", name: "Contract Test Runner", phase: 16, category: "testing",
    description: "Read-only check that the API endpoints the catalog depends on answer for the brand.",
    trigger: manual(),
    flow: [
      call("workflowsCatalog", "Catalog"),
      call("brandGet", "Brand"),
      call("contactsList", "Contacts read", () => ({ query: { limit: 1 } })),
      call("templatesList", "Templates read"),
      call("campaignsList", "Campaigns read"),
      call("adsBudgetGet", "Budget read"),
      code("Report status per endpoint", (c) => {
        const keys = ["workflowsCatalog", "brandGet", "contactsList", "templatesList", "campaignsList", "adsBudgetGet"];
        const results = keys.map((k) => ({ endpoint: k, ok: c.results[k] !== undefined }));
        return { passed: results.every((r) => r.ok), results };
      }),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflows_list"],
  },
  {
    id: "MX-110", name: "Synthetic Support Conversation Test", phase: 16, category: "testing",
    description: "Runs KB search and a Claude draft against a fixed test conversation and checks the draft cites the KB. Sends nothing to customers.",
    trigger: cron("0 5 * * *"),
    inputs: { conversation_id: "uuid" },
    flow: [
      code("Need a test conversation", (c) => {
        const id = c.input.conversation_id ?? c.config.test_conversation_id;
        return id ? { conversation_id: id } : done("no test conversation configured");
      }),
      call("kbSearch", "Probe query", (c) => ({ query: { q: String(c.config.probe_query) } })),
      sub("SW-009", "Draft for the test conversation", (c) => ({ conversation_id: c.results["0"].conversation_id })),
      code("Check the draft has citations and confidence", (c) => {
        const passed = Boolean(c.last.reply) && list(c.last.cited_doc_ids).length > 0;
        return { passed, confidence: c.last.confidence, kb_hits: list(c.results.kbSearch).length };
      }),
    ],
    integrations: ["anthropic", "internal"], mcp: ["mikxx_kb_search", "mikxx_support_draft_reply"], config: { test_conversation_id: null, probe_query: "opening hours" },
  },
  {
    id: "MX-111", name: "Sandbox Template Send Test", phase: 16, category: "testing",
    description: "Sends an approved utility template to a registered sandbox test recipient and records the API's answer. The API refuses non-test recipients in sandbox.",
    trigger: manual("Test contactId and template_id"),
    inputs: { contactId: "uuid!", template_id: "uuid!" },
    flow: [
      sub("SW-006", "Send through the API", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "transactional", template_id: c.input.template_id })),
      code("Check the API queued or dry-ran the message", (c) => ({ passed: ["queued", "dry_run", "sent", "accepted"].includes(String(c.last.delivery)), ...c.last })),
    ],
    depends: ["MX-025"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send"],
  },
  {
    id: "MX-112", name: "Approval Flow Drill", phase: 16, category: "testing",
    description: "Creates a harmless draft campaign with an empty audience, requests launch to exercise the approval path, then cancels the request. Nothing is sent.",
    trigger: manual(),
    flow: [
      code("Need a drill template", (c) => (c.config.template_id ? { name: `Approval drill ${c.now().toISOString()}`, template_id: c.config.template_id, audience_filter: { tags: ["__approval_drill_nobody__"] } } : done("no drill template configured"))),
      call("campaignsCreate", "Create a drill draft with an empty audience"),
      call("campaignRequestLaunch", "Request launch (expect 202)", (c) => ({ params: { id: c.results.campaignsCreate?.id }, body: {} })),
      code("Check that approval was required", (c) => (c.last?.approval_required === true ? { approval_id: c.last.approval_id } : block("drill.approval_not_required"))),
      call("approvalCancel", "Cancel the drill approval", (c) => ({ params: { id: c.last.approval_id }, body: { reason: "drill" } })),
    ],
    integrations: ["internal"], mcp: ["mikxx_campaigns_create", "mikxx_campaigns_request_launch", "mikxx_approvals_cancel"], approvals: ["campaign.launch"], config: { template_id: null },
  },
  {
    id: "MX-113", name: "Latency and Error Budget Monitor", phase: 16, category: "testing",
    description: "Tracks the share of failed workflow runs in the last hour against the error budget.",
    trigger: cron("*/5 * * * *"),
    flow: [
      call("runsList", "Recent runs", () => ({ query: { limit: 200 } })),
      code("Compute the failure ratio", (c) => {
        const hour = list(c.last).filter((r: any) => hoursSince(r?.created_at, c.now()) <= 1);
        const failed = hour.filter((r: any) => r?.status === "failed").length;
        const ratio = hour.length ? failed / hour.length : 0;
        return { ratio, runs: hour.length, burned: hour.length >= 10 && ratio > num(c.config.max_failure_ratio, 0.05), ...alert("Error budget burned", { ratio, runs: hour.length, failed }, "high") };
      }),
      branch("budget burned", (c) => c.last.burned === true, notify("Alert")),
    ],
    integrations: ["internal"], mcp: ["mikxx_workflow_runs_list"], config: { max_failure_ratio: 0.05 },
  },
  {
    id: "MX-114", name: "Integration Status Recorder", phase: 16, category: "testing",
    description: "Records the integration states in the run output daily so trends are visible; it reads the API's real test results and never marks anything verified itself.",
    trigger: cron("55 23 * * *"),
    flow: [
      call("integrationsList", "Current states"),
      code("Store the states as the run output", (c) => ({ at: c.now().toISOString(), states: Object.fromEntries(list(c.last).map((i: any) => [i?.provider, i?.state ?? "unknown"])) })),
    ],
    integrations: ["internal"], mcp: ["mikxx_integrations_status"],
  },

  // Phase 17 — Production deployment and launch ---------------------------------------------------
  {
    id: "MX-115", name: "Launch Readiness Gate", phase: 17, category: "launch",
    description: "Go/no-go check before launch: readiness, integrations live-verified, approved templates, recent failures.",
    trigger: manual(),
    flow: [
      call("ready", "Readiness"),
      call("integrationsList", "Integration states"),
      call("templatesList", "Approved templates"),
      call("runsList", "Recent failures", () => ({ query: { status: "failed" } })),
      code("Decide go or no-go with reasons", (c) => {
        const reasons: string[] = [];
        const checks = obj(c.results.ready?.checks);
        for (const [k, v] of Object.entries(checks)) if (!ok(v)) reasons.push(`${k} not ready`);
        for (const i of list(c.results.integrationsList)) if (i?.provider !== "meta_marketing" && i?.state !== "live") reasons.push(`${i?.provider} is ${i?.state ?? "unknown"}`);
        if (!list(c.results.templatesList).some((t: any) => t?.status === "APPROVED")) reasons.push("no approved template");
        const fails = list(c.results.runsList).filter((r: any) => hoursSince(r?.created_at, c.now()) <= 24).length;
        if (fails > 0) reasons.push(`${fails} failed runs in 24h`);
        return { go: reasons.length === 0, reasons };
      }),
    ],
    outputs: { go: "boolean", reasons: "array" },
    depends: ["MX-013", "MX-109"],
    integrations: ["internal"], mcp: ["mikxx_integrations_status", "mikxx_templates_list"],
  },
  {
    id: "MX-116", name: "Post-Deploy Smoke Test", phase: 17, category: "launch",
    description: "Read-only smoke test right after a deploy; alerts on any failure.",
    trigger: event("deploy.completed"),
    flow: [
      call("health", "Liveness"),
      call("ready", "Readiness"),
      call("workflowsCatalog", "Catalog loaded"),
      code("Collect failures", (c) => {
        const failures = Object.entries(obj(c.results.ready?.checks)).filter(([, v]) => !ok(v)).map(([k]) => k);
        if (list(c.results.workflowsCatalog).length === 0) failures.push("catalog empty");
        return { failed: failures.length > 0, failures, ...alert("Post-deploy smoke test failed", failures, "urgent") };
      }),
      branch("failed", (c) => c.last.failed === true, notify("Alert")),
    ],
    depends: ["MX-007"],
    integrations: ["internal"], mcp: ["mikxx_workflows_list"],
  },
  {
    id: "MX-117", name: "Live Mode Request Assistant", phase: 17, category: "launch",
    description: "Prepares the evidence pack for turning on platform live mode (verified integrations, platform flags) and asks a superadmin to file the request in the dashboard. It cannot enable live mode itself.",
    trigger: manual(),
    flow: [
      call("integrationsList", "Verified integrations"),
      call("ready", "Platform flags"),
      code("Build the evidence pack", (c) => {
        const integ = list(c.results.integrationsList).map((i: any) => ({ provider: i?.provider, state: i?.state, last_test_at: i?.last_test_at ?? null }));
        const unverified = integ.filter((i) => !["sandbox_verified", "live"].includes(String(i.state)));
        return alert(unverified.length ? "Live mode: not ready yet" : "Live mode: evidence ready for a superadmin request", { integrations: integ, live_mode: c.results.ready?.live_mode ?? null, unverified: unverified.map((i) => i.provider) }, "high");
      }),
      notify("Ask a superadmin to request live mode"),
    ],
    depends: ["MX-115"],
    integrations: ["internal"], mcp: ["mikxx_integrations_status"],
  },
  {
    id: "MX-118", name: "Rollback Watch", phase: 17, category: "launch",
    description: "After a deploy, watches the failure ratio and readiness and recommends rollback when thresholds break.",
    trigger: event("deploy.completed"),
    flow: [
      call("runsList", "Runs since the deploy", () => ({ query: { limit: 200 } })),
      call("ready", "Readiness"),
      code("Compare with thresholds", (c) => {
        const since = list(c.results.runsList).filter((r: any) => hoursSince(r?.created_at, c.now()) * 60 <= num(c.config.watch_minutes, 120));
        const ratio = since.length ? since.filter((r: any) => r?.status === "failed").length / since.length : 0;
        const notReady = Object.values(obj(c.results.ready?.checks)).some((v) => !ok(v));
        return { rollback: notReady || (since.length >= 10 && ratio > num(c.config.max_failure_ratio, 0.1)), ...alert("Rollback recommended", { ratio, runs: since.length, not_ready: notReady }, "urgent") };
      }),
      branch("rollback recommended", (c) => c.last.rollback === true, notify("Recommend rollback")),
    ],
    depends: ["MX-116"],
    integrations: ["internal"], mcp: ["mikxx_workflow_runs_list"], config: { watch_minutes: 120, max_failure_ratio: 0.1 },
  },
  {
    id: "MX-119", name: "Workflow Enablement Wave Planner", phase: 17, category: "launch",
    description: "Plans enabling workflows in waves following the dependency graph and requests each enable (workflow.enable approval each). Approvals are followed up by MX-096 reminders.",
    trigger: manual("Wave number"),
    inputs: { wave: "integer!" },
    flow: [
      call("workflowsCatalog", "Catalog with dependencies"),
      code("Order workflows by dependency depth and pick the wave", (c) => {
        const wfs = list(c.last).filter((w: any) => w?.kind !== "subworkflow" && w?.id);
        const deps = new Map<string, string[]>(wfs.map((w: any) => [w.id, list<string>(w.depends_on).filter((d) => d.startsWith("MX-"))]));
        const depth = new Map<string, number>();
        const d = (id: string, seen: Set<string> = new Set()): number => {
          if (depth.has(id)) return depth.get(id)!;
          if (seen.has(id)) return 0;
          seen.add(id);
          const v = Math.max(0, ...(deps.get(id) ?? []).map((x) => d(x, seen) + 1));
          depth.set(id, v);
          return v;
        };
        const wave = wfs.map((w: any) => w.id as string).filter((id) => d(id) === num(c.input.wave, 0)).slice(0, num(c.config.max_per_wave, 20));
        if (wave.length === 0) done("no workflows in this wave");
        return wave;
      }),
      each("workflow in the wave", (c) => c.last, call("wfConfigPut", "Request enabling the workflow (approval-gated)", (c) => ({ params: { id: c.vars.item }, body: { enabled: true } })), 100),
      code("List the approval requests", (c) => ({ requested: list(c.last).map((r: any) => r?.approval_id ?? null), workflows: c.results["1"] })),
    ],
    depends: ["MX-011", "MX-115"],
    integrations: ["internal"], mcp: ["mikxx_workflows_list", "mikxx_workflows_get_config", "mikxx_approvals_get"], approvals: ["workflow.enable"], config: { max_per_wave: 20 },
  },
  {
    id: "MX-120", name: "Launch Day Command Center", phase: 17, category: "launch",
    description: "Hourly launch-day status: readiness, message volume, pending approvals and ad spend against caps.",
    trigger: cron("0 * * * *"),
    flow: [
      call("ready", "Platform flags"),
      call("analytics", "Volumes"),
      call("approvalsList", "Pending approvals", () => ({ query: { status: "pending" } })),
      call("adsBudgetGet", "Spend vs caps"),
      code("Compose the status", (c) =>
        alert(
          "Launch status",
          {
            live_mode: c.results.ready?.live_mode ?? null,
            outbound_paused: c.results.ready?.outbound_paused ?? null,
            messages: obj(c.results.analytics?.messages),
            pending_approvals: list(c.results.approvalsList).length,
            spend_today_minor: num(c.results.adsBudgetGet?.spent_today_minor),
            daily_cap_minor: num(c.results.adsBudgetGet?.daily_cap_minor),
          },
          "low",
        ),
      ),
      notify("Post the status"),
    ],
    depends: ["MX-095", "MX-115"],
    integrations: ["internal"], mcp: ["mikxx_analytics_summary", "mikxx_approvals_list", "mikxx_ads_get_budget"],
  },
];
