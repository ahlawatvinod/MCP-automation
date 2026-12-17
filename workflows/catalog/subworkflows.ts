import { branch, call, code, type Def, gate, subTrigger, sub, wait } from "./dsl.ts";
import { alert, block, brandTimezone, countBy, done, list, num, obj, zonedParts } from "./lib.ts";

/** Reusable sub-workflows (SW-xxx). Every MX workflow runs SW-001, SW-014, SW-002 first and SW-003 last. */
export const SUBWORKFLOWS: Def[] = [
  {
    id: "SW-001",
    name: "Resolve Brand Context",
    phase: 1,
    category: "shared",
    description: "Loads the brand profile and its integration activation states so later steps know the brand's timezone and which integrations are disabled, sandbox or live. Stops (blocked) when the brand is not active.",
    trigger: subTrigger(),
    outputs: { brand: "object", integrations: "array" },
    flow: [
      call("brandGet", "Load brand profile, status and timezone", () => ({})),
      call("integrationsList", "Load per-provider activation state"),
      code("Stop when the brand is not active; return brand and integrations", (c) => {
        const brand = obj(c.results.brandGet);
        if (brand.status && brand.status !== "active") block(`brand.${brand.status}`);
        return { brand, integrations: list(c.results.integrationsList) };
      }),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_brands_get", "mikxx_integrations_status"],
  },
  {
    id: "SW-002",
    name: "Record Workflow Run Start",
    phase: 1,
    category: "shared",
    description: "Marks the run as running. The engine host normally creates the run (queued) and passes its id; only when no run id is known does this create one. The API refuses runs of workflows not enabled for the brand, which ends the workflow as blocked.",
    trigger: subTrigger(),
    inputs: { workflow_id: "string!", trigger: "string", input: "object" },
    outputs: { run_id: "uuid" },
    flow: [
      branch("the host already created the run", (c) => Boolean(c.runId), call("runPatch", "Mark the existing run running", (c) => ({ params: { id: c.runId }, body: { status: "running" } }))),
      branch("no run exists yet", (c) => !c.runId, call("runsCreate", "Create the run (status running)", (c) => ({ body: { workflow_id: c.input.workflow_id, status: "running", trigger: c.input.trigger ?? "manual", input: obj(c.input.input) } }))),
      code("Return the run id", (c) => ({ run_id: c.runId ?? c.results.runsCreate?.id ?? c.results.runsCreate?.run_id })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_workflow_runs_list"],
  },
  {
    id: "SW-003",
    name: "Record Workflow Run Finish",
    phase: 1,
    category: "shared",
    description: "Closes the run with its final status and output summary.",
    trigger: subTrigger(),
    inputs: { run_id: "uuid", status: "enum:succeeded|failed|blocked|awaiting_approval|waiting", output: "object" },
    outputs: { run_id: "uuid" },
    flow: [
      code("Skip when there is no run to finish", (c) => (c.input.run_id ? c.input : done("no run id"))),
      call("runPatch", "Set final status and output", (c) => ({ params: { id: c.input.run_id }, body: { status: c.input.status ?? "succeeded", output: obj(c.input.output) } })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_workflow_runs_list"],
  },
  {
    id: "SW-004",
    name: "Error Handler and Retry Policy",
    phase: 1,
    category: "shared",
    description:
      "Run by the engine after any workflow fails (the run is already marked failed). Classifies the failure: policy refusals are final and never retried; rate limits and server errors are transient with an exponential backoff the host may use; then notifies admins.",
    trigger: { type: "event", detail: "engine: after a workflow run fails" },
    errorHandler: true,
    inputs: { workflow_id: "string", run_id: "uuid", error: "object" },
    outputs: { retryable: "boolean", backoff_seconds: "integer" },
    flow: [
      code("Classify the error: policy and auth are final; 429, 5xx and network errors are retryable with backoff", (c) => {
        const err = obj(c.input.error);
        const message = String(err.message ?? "");
        const status = num(err.http_status ?? (message.match(/\b([45]\d\d)\b/) ?? [])[1], 0);
        const policy = status === 422 || String(err.code ?? "").startsWith("policy.");
        const retryable = !policy && (status === 429 || status >= 500 || status === 0);
        const attempt = num(c.input.attempt, 1);
        const backoff_seconds = retryable ? Math.min(900, 30 * 2 ** (attempt - 1)) : 0;
        return {
          retryable,
          backoff_seconds,
          ...alert(`Workflow ${c.input.workflow_id ?? c.workflowId} failed`, { code: err.code, status, message: message.slice(0, 500), retryable, run_id: c.input.run_id }, retryable ? "normal" : "high"),
        };
      }),
      sub("SW-008", "Notify brand admins with the classified error"),
      code("Return the classification", (c) => ({ retryable: c.results["0"]?.retryable, backoff_seconds: c.results["0"]?.backoff_seconds })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_workflow_runs_list"],
  },
  {
    id: "SW-005",
    name: "Consent Check",
    phase: 4,
    category: "shared",
    description: "Reads a contact's current consent and opt-out state for a purpose. Advisory only: the API enforces consent again on every send.",
    trigger: subTrigger(),
    inputs: { contactId: "uuid!", purpose: "enum:marketing|transactional|support" },
    outputs: { allowed: "boolean", reason: "string" },
    flow: [
      call("contactGet", "Load contact with current consent per channel and purpose", (c) => ({ params: { id: c.input.contactId ?? c.input.contact_id } })),
      code("Decide whether contacting is allowed for the purpose", (c) => {
        const contact = obj(c.last);
        const purpose = c.input.purpose ?? "marketing";
        const optedOut = Boolean(contact.opted_out_at ?? contact.opted_out);
        const consent = list(contact.consent).find((x: any) => x?.channel === "whatsapp" && x?.purpose === purpose);
        const allowed = purpose === "marketing" ? !optedOut && consent?.status === "granted" : !optedOut || purpose === "support";
        return { contact_id: contact.id ?? c.input.contactId, allowed, reason: allowed ? "ok" : optedOut ? "opted_out" : "no_consent" };
      }),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_contacts_get"],
  },
  {
    id: "SW-006",
    name: "Policy-Checked WhatsApp Send",
    phase: 4,
    category: "shared",
    description:
      "The only way workflows send WhatsApp messages: through the Mikxx API, which enforces consent, opt-outs, the 24-hour window, approved templates, rate limits, sandbox recipients and live mode. A policy refusal (422) ends the workflow as blocked and is never retried.",
    trigger: subTrigger(),
    inputs: { contactId: "uuid!", kind: "enum:session|template", purpose: "enum:marketing|transactional|support", text: "string", template_id: "uuid", components: "array" },
    outputs: { message_id: "uuid", delivery: "enum:queued|dry_run" },
    flow: [
      call("messageSend", "Ask the API to send; policy runs server-side", (c) => ({
        body: {
          contact_id: c.input.contactId ?? c.input.contact_id,
          kind: c.input.kind ?? (c.input.template_id ? "template" : "session"),
          purpose: c.input.purpose ?? "transactional",
          text: c.input.text,
          template_id: c.input.template_id,
          components: c.input.components,
        },
      })),
      code("Return the message id and delivery state", (c) => ({ message_id: c.last?.message_id ?? c.last?.id, delivery: c.last?.status ?? "queued", decision: c.last?.decision })),
    ],
    integrations: ["whatsapp", "internal"],
    mcp: ["mikxx_messages_send"],
  },
  {
    id: "SW-007",
    name: "Request Approval and Await Decision",
    phase: 14,
    category: "shared",
    description:
      "Waits on an approval request by id: the run pauses as awaiting_approval and resumes when people decide. Approved or executed continues; rejected, expired, cancelled or failed ends the workflow as blocked. Machine clients can never approve.",
    trigger: subTrigger(),
    inputs: { approval_id: "uuid!" },
    outputs: { approval_status: "string", result: "object" },
    flow: [
      gate("Pause until people decide the approval", (c) => c.input.approval_id),
      code("Return the decision outcome", (c) => ({ approval_status: "approved", result: c.last ?? null })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_approvals_get"],
  },
  {
    id: "SW-008",
    name: "Notify Brand Admins",
    phase: 14,
    category: "shared",
    description: "Raises an item in the brand's escalation inbox (visible on the dashboard) for anything a person should see.",
    trigger: subTrigger(),
    inputs: { title: "string", message: "string", priority: "enum:low|normal|high|urgent" },
    outputs: { escalation_id: "uuid" },
    flow: [
      code("Build the inbox item from the caller's title, message and priority", (c) => {
        const i = obj(c.input);
        const priority = ["low", "normal", "high", "urgent"].includes(i.priority) ? i.priority : "normal";
        const message = typeof i.message === "string" ? i.message : JSON.stringify(i.message ?? i).slice(0, 4000);
        return { title: String(i.title ?? `${c.workflowId} notification`).slice(0, 200), message, priority, source: c.workflowId, kind: "admin_notice" };
      }),
      call("escalationsCreate", "Create the admin-visible inbox item"),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_escalations_create"],
  },
  {
    id: "SW-009",
    name: "Claude Reply Generation",
    phase: 8,
    category: "shared",
    description: "Asks the API for a Claude draft grounded in the brand knowledge base. Returns the draft and confidence; it never sends.",
    trigger: subTrigger(),
    inputs: { conversation_id: "uuid!" },
    outputs: { reply: "string", confidence: "number", needs_human: "boolean", cited_doc_ids: "string[]" },
    flow: [
      call("draftReply", "Generate a knowledge-grounded draft (Claude, server-side)", (c) => ({ body: { conversation_id: c.input.conversation_id } })),
      code("Escalate when AI is unavailable, flagged, or below the confidence threshold", (c) => {
        const d = obj(c.last);
        const min = num(c.config.min_confidence, 0.6);
        const reply = typeof d.reply === "string" ? d.reply : typeof d.text === "string" ? d.text : "";
        const confidence = num(d.confidence, 0);
        return { reply, confidence, cited_doc_ids: list(d.cited_doc_ids), needs_human: !reply || d.needs_human === true || confidence < min, conversation_id: c.input.conversation_id };
      }),
    ],
    integrations: ["anthropic", "internal"],
    mcp: ["mikxx_support_draft_reply"],
    config: { min_confidence: 0.6 },
  },
  {
    id: "SW-010",
    name: "Escalate to Human",
    phase: 8,
    category: "shared",
    description: "Turns AI off for the conversation and opens an escalation so a person answers next.",
    trigger: subTrigger(),
    inputs: { conversation_id: "uuid!", reason: "string", priority: "enum:low|normal|high|urgent" },
    outputs: { escalation_id: "uuid" },
    flow: [
      call("conversationHandoff", "Disable AI replies and move to the human queue", (c) => ({ params: { id: c.input.conversation_id }, body: { ai_enabled: false } })),
      call("escalationsCreate", "Open an escalation with reason and priority", (c) => ({
        body: { conversation_id: c.input.conversation_id, reason: c.input.reason ?? "needs_human", priority: c.input.priority ?? "normal" },
      })),
      code("Return the escalation id", (c) => ({ escalation_id: c.last?.id, conversation_id: c.input.conversation_id })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_conversations_handoff", "mikxx_escalations_create"],
  },
  {
    id: "SW-011",
    name: "Audit Trail Lookup",
    phase: 15,
    category: "shared",
    description: "Reads the brand's append-only audit log for an action prefix and counts entries by action.",
    trigger: subTrigger(),
    inputs: { action: "string", limit: "integer" },
    outputs: { total: "integer", by_action: "object", items: "array" },
    flow: [
      call("auditList", "Read audit entries", (c) => ({ query: { action: c.input.action, limit: num(c.input.limit, 200) } })),
      code("Count entries by action", (c) => {
        const items = list(c.last);
        return { total: items.length, by_action: countBy(items, (r: any) => r?.action), items };
      }),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_audit_query"],
  },
  {
    id: "SW-012",
    name: "Template Status Sync",
    phase: 4,
    category: "shared",
    description: "Pulls WhatsApp template review statuses from Meta through the API and returns templates that are not approved.",
    trigger: subTrigger(),
    outputs: { changed: "array" },
    flow: [
      call("templatesSync", "API pulls template statuses from Meta", () => ({ body: {} })),
      call("templatesList", "Read the refreshed template list"),
      code("List templates that are not APPROVED", (c) => ({
        changed: list(c.last)
          .filter((t: any) => t?.status && t.status !== "APPROVED" && t.status !== "DRAFT")
          .map((t: any) => ({ id: t.id, name: t.name, language: t.language, status: t.status })),
      })),
    ],
    integrations: ["whatsapp", "internal"],
    mcp: ["mikxx_templates_sync", "mikxx_templates_list"],
  },
  {
    id: "SW-013",
    name: "Schedule Window Guard",
    phase: 9,
    category: "shared",
    description: "Holds proactive messages outside the brand's allowed sending hours (brand timezone, default 09:00-21:00). Inside the window it continues at once; outside, the run waits until the window opens.",
    trigger: subTrigger(),
    inputs: { start_hour: "integer", end_hour: "integer" },
    outputs: { delay_seconds: "integer" },
    flow: [
      code("Seconds until the next allowed sending time in the brand timezone", (c) => {
        const start = num(c.input.start_hour ?? c.config.start_hour, 9);
        const end = num(c.input.end_hour ?? c.config.end_hour, 21);
        const { hour, minute } = zonedParts(c.now(), brandTimezone(c));
        let delay = 0;
        if (hour < start) delay = ((start - hour) * 60 - minute) * 60;
        else if (hour >= end) delay = ((24 - hour + start) * 60 - minute) * 60;
        return { ...obj(c.input), delay_seconds: Math.max(0, delay) };
      }),
      branch("outside allowed hours", (c) => num(c.last?.delay_seconds) > 0, wait(0, "Hold until the sending window opens", (c) => num(c.last?.delay_seconds))),
    ],
    integrations: ["internal"],
    config: { start_hour: 9, end_hour: 21 },
  },
  {
    id: "SW-014",
    name: "Load Workflow Config",
    phase: 1,
    category: "shared",
    description: "Reads the brand's versioned config for the calling workflow and ends the run as blocked unless the workflow is enabled for that brand.",
    trigger: subTrigger(),
    inputs: { workflow_id: "string!" },
    outputs: { enabled: "boolean", config: "object", config_version: "integer" },
    flow: [
      call("wfConfigGet", "Read enabled flag and versioned config", (c) => ({ params: { id: c.input.workflow_id ?? c.workflowId } })),
      code("Block when the workflow is disabled for this brand", (c) => {
        const r = obj(c.last);
        if (r.enabled !== true) block("workflow.disabled");
        return { enabled: true, config: obj(r.config), config_version: r.config_version ?? r.version ?? null };
      }),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_workflows_get_config"],
  },
  {
    id: "SW-015",
    name: "Rate-Limited Batch Planner",
    phase: 9,
    category: "shared",
    description: "Validates and splits a list into batches so callers pace their API calls (the API rate-limits too). Blocks lists larger than the configured maximum.",
    trigger: subTrigger(),
    inputs: { items: "array!", per_batch: "integer", max_items: "integer" },
    outputs: { batches: "array", total: "integer" },
    flow: [
      code("Split the items into batches; refuse oversized lists", (c) => {
        const items = list(c.input.items);
        const max = num(c.input.max_items ?? c.config.max_items, 1000);
        if (items.length > max) block("batch.too_large", { total: items.length, max });
        const size = Math.max(1, num(c.input.per_batch ?? c.config.per_batch, 20));
        const batches: unknown[][] = [];
        for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
        return { batches, total: items.length, items };
      }),
    ],
    integrations: ["internal"],
    config: { per_batch: 20, max_items: 1000 },
  },
  {
    id: "SW-016",
    name: "Contact Upsert with Consent",
    phase: 13,
    category: "shared",
    description: "Creates or updates a contact (phone normalised by the API) and records marketing consent only when real evidence is supplied.",
    trigger: subTrigger(),
    inputs: { phone: "string!", name: "string", email: "string", consent_marketing: "boolean", evidence: "object", source: "string" },
    outputs: { contact_id: "uuid", consent_recorded: "boolean" },
    flow: [
      code("Require a phone or email", (c) => (c.input.phone || c.input.email ? c.input : block("contact.missing_identifier"))),
      call("contactsCreate", "Create or update the contact", (c) => ({ body: { phone: c.input.phone, name: c.input.name, email: c.input.email, source: c.input.source ?? c.workflowId, tags: c.input.tags } })),
      branch(
        "marketing consent with evidence was supplied",
        (c) => c.input.consent_marketing === true && Object.keys(obj(c.input.evidence)).length > 0,
        call("consent", "Record granted marketing consent with its evidence (append-only)", (c) => ({
          params: { id: c.results.contactsCreate?.id },
          body: { channel: "whatsapp", purpose: "marketing", status: "granted", source: c.input.source ?? c.workflowId, evidence: c.input.evidence },
        })),
      ),
      code("Return the contact id", (c) => ({ contact_id: c.results.contactsCreate?.id, consent_recorded: Boolean(c.results.consent) })),
    ],
    integrations: ["internal"],
    mcp: ["mikxx_contacts_upsert", "mikxx_consent_record"],
  },
];
