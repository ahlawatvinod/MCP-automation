import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTION_RULES, type CatalogEntry } from "@mikxx/core";
import { API, type ApiKey } from "../../workflows/catalog/api.ts";
import { type Def, EVENT_NAMES, expandFlow, walk } from "../../workflows/catalog/dsl.ts";
import { ALL_DEFS, MCP_TOOLS, MX_DEFS, SUB_DEFS } from "../../workflows/catalog/index.ts";
import { runWorkflow, type ApiPort, type HttpMethod, type RunResult } from "../../workflows/engine/index.ts";
import { parseCron } from "../../workflows/engine/schedule.ts";
import { buildCatalog, definitionHash, definitionSource, OUT, ROOT } from "../../workflows/generator/build.ts";

const byId = new Map(ALL_DEFS.map((d) => [d.id, d]));
const catalog: CatalogEntry[] = JSON.parse(readFileSync(OUT.catalog, "utf8"));

/** Every METHOD + path the contract documents, with [optional] segments and ?query expanded. */
function contractEndpoints(): Set<string> {
  const md = readFileSync(join(ROOT, "docs/API-CONTRACT.md"), "utf8");
  const out = new Set<string>();
  const expand = (p: string): string[] => {
    const m = p.match(/^(.*?)\[([^\]]+)\](.*)$/);
    return m ? [...expand(m[1]! + m[3]!), ...expand(m[1]! + m[2]! + m[3]!)] : [p];
  };
  for (const line of md.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 3 || !/^(GET|POST|PUT|PATCH|DELETE)(\/(GET|POST|PUT|PATCH|DELETE))*$/.test(cells[1]!)) continue;
    for (const raw of cells[2]!.split(",")) for (const path of expand(raw.trim().replace(/\?.*$/, ""))) for (const m of cells[1]!.split("/")) out.add(`${m} ${path}`);
  }
  return out;
}

describe("workflow catalog", () => {
  it("has exactly 120 MX workflows numbered MX-001..MX-120 and 12-16 sub-workflows", () => {
    expect(MX_DEFS).toHaveLength(120);
    expect(MX_DEFS.map((d) => d.id)).toEqual(Array.from({ length: 120 }, (_, i) => `MX-${String(i + 1).padStart(3, "0")}`));
    expect(SUB_DEFS.length).toBeGreaterThanOrEqual(12);
    expect(SUB_DEFS.length).toBeLessThanOrEqual(16);
    expect(SUB_DEFS.map((d) => d.id)).toEqual(Array.from({ length: SUB_DEFS.length }, (_, i) => `SW-${String(i + 1).padStart(3, "0")}`));
  });

  it("has unique ids and names and covers all 17 phases", () => {
    expect(new Set(ALL_DEFS.map((d) => d.id)).size).toBe(ALL_DEFS.length);
    expect(new Set(ALL_DEFS.map((d) => d.name.toLowerCase())).size).toBe(ALL_DEFS.length);
    expect([...new Set(MX_DEFS.map((d) => d.phase))].sort((a, b) => a - b)).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
  });

  it("uses only known API keys, and every code, branch and each step has a function", () => {
    for (const d of ALL_DEFS) {
      expect(d.flow.length, d.id).toBeGreaterThan(0);
      for (const i of walk(d.flow)) {
        if (i.t === "call") expect(Object.keys(API), `${d.id}: ${i.api}`).toContain(i.api);
        if (i.t === "code") expect(typeof i.fn, `${d.id}: ${i.text}`).toBe("function");
        if (i.t === "branch") expect(typeof i.when, `${d.id}: ${i.condition}`).toBe("function");
        if (i.t === "each") expect(typeof i.items, `${d.id}: ${i.purpose}`).toBe("function");
        if (i.t === "wait") expect(i.seconds, d.id).toBeGreaterThanOrEqual(0);
        expect(["call", "sub", "code", "wait", "gate", "branch", "each"]).toContain(i.t);
      }
    }
  });

  it("resolves every sub-workflow and depends_on reference", () => {
    for (const d of ALL_DEFS) {
      for (const i of walk(expandFlow(d))) if (i.t === "sub") expect(byId.get(i.id)?.id.startsWith("SW-"), `${d.id} -> ${i.id}`).toBe(true);
      for (const r of d.depends ?? []) expect(byId.has(r), `${d.id} -> ${r}`).toBe(true);
    }
  });

  it("has no dependency cycles (depends_on and sub-workflow calls)", () => {
    const state = new Map<string, 1 | 2>();
    const edges = (d: Def) => [...(d.depends ?? []), ...walk(expandFlow(d)).flatMap((i) => (i.t === "sub" ? [i.id] : []))];
    const visit = (id: string, path: string[]) => {
      if (state.get(id) === 2) return;
      if (state.get(id) === 1) throw new Error(`cycle: ${[...path, id].join(" -> ")}`);
      state.set(id, 1);
      for (const n of edges(byId.get(id)!)) visit(n, [...path, id]);
      state.set(id, 2);
    };
    for (const d of ALL_DEFS) expect(() => visit(d.id, [])).not.toThrow();
  });

  it("parses every cron expression and knows every event name", () => {
    for (const d of MX_DEFS) {
      expect(["cron", "event", "manual", "webhook"], d.id).toContain(d.trigger.type);
      if (d.trigger.type === "cron") expect(() => parseCron(d.trigger.detail), d.id).not.toThrow();
      if (d.trigger.type === "event") expect(EVENT_NAMES as readonly string[], d.id).toContain(d.trigger.detail);
    }
  });

  it("calls only endpoints documented in docs/API-CONTRACT.md, never Meta or people-only endpoints", () => {
    const contract = contractEndpoints();
    expect(contract.size).toBeGreaterThan(40);
    for (const [key, ep] of Object.entries(API)) {
      expect(contract.has(`${ep.method} ${ep.path}`), `${key}: ${ep.method} ${ep.path}`).toBe(true);
      expect(ep.path).not.toMatch(/graph\.facebook\.com|\/admin\/|\/credentials|\/channels|\/decision|\/api-keys|\/activate$/);
    }
  });

  it("requests only ACTION_RULES approvals, and declares them wherever it calls an approval-gated endpoint", () => {
    const gated: ApiKey[] = ["templateSubmit", "campaignRequestLaunch", "socialRequestPublish", "adsRequestCreate", "adsRequestActivate", "adsRequestBudget", "wfConfigPut"];
    for (const d of ALL_DEFS) {
      for (const a of d.approvals ?? []) expect(Object.keys(ACTION_RULES), `${d.id}: ${a}`).toContain(a);
      const callsGated = walk(d.flow).some((i) => i.t === "call" && gated.includes(i.api));
      if (callsGated) expect(d.approvals?.length ?? 0, d.id).toBeGreaterThan(0);
    }
  });

  it("references only known MCP tool names of the form mikxx_<area>_<verb>", () => {
    for (const d of ALL_DEFS) for (const t of d.mcp ?? []) {
      expect(t).toMatch(/^mikxx_[a-z]+(_[a-z]+)+$/);
      expect(MCP_TOOLS as readonly string[]).toContain(t);
    }
  });

  it("dist/catalog.json is current, complete and hashed", () => {
    const { entries } = buildCatalog();
    expect(catalog).toEqual(JSON.parse(JSON.stringify(entries)));
    expect(catalog).toHaveLength(ALL_DEFS.length);
    for (const e of catalog) {
      expect(e.definition_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(e).not.toHaveProperty("n8n_file");
      expect(e.version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(JSON.stringify(catalog)).not.toMatch(/n8n/i);
  });

  it("hashes each definition's own source, so changing a step function changes the hash", () => {
    for (const d of ALL_DEFS) expect(definitionSource(d.id), d.id).toContain(`id: "${d.id}"`);
    const d = byId.get("MX-071")!;
    const src = definitionSource(d.id);
    expect(src).toContain("hot_score");
    expect(definitionHash(d, undefined, src.replace("hot_score, 80", "hot_score, 70"))).not.toBe(definitionHash(d));
    expect(definitionHash(d)).toBe(catalog.find((e) => e.id === "MX-071")!.definition_hash);
  });
});

// Run every workflow against a scripted API ---------------------------------------------------------
const NOW = new Date("2026-12-17T06:30:00Z"); // Thursday, 12:00 in Asia/Kolkata
const iso = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BRAND = U(1);
const approval = { approval_required: true, approval_id: U(99) };

const BODIES: Record<ApiKey, [number, unknown]> = {
  health: [200, { ok: true }],
  ready: [200, { ok: true, checks: { database: true, redis: true }, live_mode: false, outbound_paused: false, ai_available: true }],
  me: [200, { id: U(2), kind: "engine", scopes: ["brand.read"] }],
  brandGet: [200, { id: BRAND, slug: "acme", status: "active", timezone: "Asia/Kolkata" }],
  membersGet: [200, { items: [{ user_id: U(3), email: "a@example.test", role: "admin" }, { user_id: U(4), email: "b@example.test", role: "agent" }] }],
  approvalsList: [200, { items: [{ id: U(99), action: "campaign.launch", status: "pending", created_at: iso(10), expires_at: iso(-2), requested_by_kind: "mcp" }] }],
  approvalGet: [200, { id: U(99), action: "campaign.launch", status: "approved", requested_by_kind: "mcp", result: { ok: true } }],
  approvalCancel: [200, { id: U(99), status: "cancelled" }],
  contactsList: [200, { items: [{ id: U(10), phone: "+919800000000", email: "c@example.test", name: "Asha" }] }],
  contactsCreate: [201, { id: U(10) }],
  contactGet: [200, { id: U(10), opted_out_at: null, consent: [{ channel: "whatsapp", purpose: "marketing", status: "granted" }] }],
  contactPatch: [200, { id: U(10) }],
  consent: [201, { id: U(11) }],
  optOut: [200, { id: U(10), opted_out_at: iso(0) }],
  conversationsList: [200, { items: [{ id: U(20), status: "closed", first_message: "what time do you open?", last_message_at: iso(1), assigned_to: U(3) }] }],
  conversationGet: [200, { id: U(20), ai_enabled: true, status: "open", window_expires_at: iso(-10) }],
  conversationReply: [200, { message_id: U(21), status: "queued" }],
  conversationHandoff: [200, { id: U(20), ai_enabled: false }],
  messageSend: [200, { message_id: U(21), status: "queued", decision: { allowed: true } }],
  messageGet: [200, { id: U(21), status: "sent", kind: "session", sent_at: iso(3), contact_id: U(10), error_code: "131000", text: "hi" }],
  escalationsList: [200, { items: [{ id: U(30), status: "open", reason: "low_confidence", question: "do you ship to Pune?", created_at: iso(5) }] }],
  escalationsCreate: [201, { id: U(30) }],
  escalationResolve: [200, { id: U(30), status: "resolved" }],
  kbList: [200, { items: [{ id: U(40), title: "Hours", tags: ["archive"], updated_at: iso(24 * 200) }] }],
  kbCreate: [201, { id: U(40) }],
  kbGet: [200, { id: U(40), title: "Hours", content: "Old content" }],
  kbUpdate: [200, { id: U(40), version: 2 }],
  kbDelete: [204, null],
  kbSearch: [200, { items: [{ document_id: U(40), content: "We open at 9 am every day." }] }],
  draftReply: [200, { reply: "We open at 9 am.", confidence: 0.9, cited_doc_ids: [U(40)] }],
  templatesList: [200, { items: [{ id: U(50), name: "cart_reminder", language: "en", status: "APPROVED" }, { id: U(51), name: "old", status: "REJECTED" }] }],
  templatesCreate: [201, { id: U(50), status: "DRAFT" }],
  templateSubmit: [202, approval],
  templatesSync: [200, { synced: 2 }],
  campaignsList: [200, { items: [{ id: U(60), status: "running", scheduled_at: iso(2), stats: { sent: 100, opted_out: 5 } }] }],
  campaignsCreate: [201, { id: U(60), status: "draft" }],
  campaignGet: [200, { id: U(60), name: "Diwali", status: "draft", stats: { sent: 100, delivered: 95, read: 60, replied: 5, opted_out: 1 } }],
  campaignPreview: [200, { eligible: 80, excluded: { no_consent: 20 } }],
  campaignRequestLaunch: [202, approval],
  campaignPause: [200, { id: U(60), status: "paused" }],
  leadsList: [200, { items: [{ id: U(70), status: "open", created_at: iso(2), payload: { campaign_id: U(80) } }] }],
  leadsCreate: [201, { id: U(70) }],
  leadScore: [200, { id: U(70), score: 85 }],
  contactStage: [200, { id: U(10), crm_stage: "contacted" }],
  activitiesList: [200, { items: [{ id: U(71), type: "task", text: "Call back", done: false, due_at: iso(30) }] }],
  activitiesCreate: [201, { id: U(71) }],
  pipeline: [200, { items: [{ stage: "new", count: 3 }] }],
  socialList: [200, { items: [{ id: U(90), status: "draft", content: "New menu! https://x.test", published_at: iso(5), metrics: { likes: 3 } }] }],
  socialCreate: [201, { id: U(90), status: "draft" }],
  socialRequestPublish: [202, approval],
  connectorSend: [202, { ...approval, action: "email.send" }],
  webhookDeliver: [202, { delivery_id: U(50), status: "queued" }],
  connectorDeliveries: [200, { items: [] }],
  sheetAppend: [202, { delivery_id: U(51), status: "queued" }],
  driveFile: [202, { delivery_id: U(52), status: "queued" }],
  analyticsReport: [200, { property_id: "123456", rows: [], row_count: 0 }],
  adsBudgetGet: [200, { daily_cap_minor: 100000, spent_today_minor: 120000, per_campaign_daily_cap_minor: 50000 }],
  adsList: [200, { items: [{ id: U(80), name: "Leads", status: "draft", insights: { spend_minor: 9000, results: 2 } }] }],
  adsCreate: [201, { id: U(80), status: "draft" }],
  adsRequestCreate: [202, approval],
  adsRequestActivate: [202, approval],
  adsRequestBudget: [202, approval],
  adsPause: [200, { id: U(80), status: "paused" }],
  integrationsList: [200, { items: [{ provider: "whatsapp", state: "sandbox_verified", quality_rating: "GREEN", messaging_limit: 1000 }, { provider: "anthropic", state: "sandbox" }] }],
  workflowsCatalog: [200, { items: [{ id: "MX-001", kind: "workflow", depends_on: [], definition_hash: "abc" }, { id: "MX-002", kind: "workflow", depends_on: ["MX-001"], definition_hash: "def" }] }],
  workflowGet: [200, { id: "MX-071", config_schema: { properties: { hot_score: {} } } }],
  wfConfigGet: [200, { enabled: true, config: {}, config_version: 1 }],
  wfConfigPut: [202, approval],
  wfConfigHistory: [200, { items: [{ workflow_id: "MX-001", version: 1, changed_by: U(3) }] }],
  runsCreate: [201, { id: U(100) }],
  runPatch: [200, { id: U(100) }],
  runsList: [200, { items: [{ id: U(100), workflow_id: "MX-001", status: "failed", created_at: iso(0.1), finished_at: iso(0.1) }] }],
  auditList: [200, { items: [{ action: "message.sent", created_at: iso(1), details: { purpose: "marketing", contact_id: U(10) } }] }],
  analytics: [200, { messages: { total: 10, business_initiated_24h: 900, last_inbound_at: iso(0.5) }, consent: { opt_outs: 1 }, leads: { new: 2 } }],
  approvalRequest: [202, approval],
};

const ROUTES = (Object.entries(API) as [ApiKey, { method: string; path: string }][]).map(([key, ep]) => ({
  key,
  method: ep.method,
  re: new RegExp(`^${ep.path.replace(/\{brandId\}|\{id\}/g, "[^/]+")}$`),
}));

export function fakeApi(): ApiPort & { calls: { method: string; path: string; key: ApiKey }[] } {
  const calls: { method: string; path: string; key: ApiKey }[] = [];
  return {
    calls,
    async request(method: HttpMethod, path: string) {
      const route = ROUTES.find((r) => r.method === method && r.re.test(path));
      if (!route) return { status: 404, body: { error: { code: "not_found", message: `${method} ${path}` } } };
      calls.push({ method, path, key: route.key });
      const [status, body] = BODIES[route.key];
      return { status, body: JSON.parse(JSON.stringify(body)) };
    },
  };
}

function sampleInput(d: Def): Record<string, unknown> {
  const special: Record<string, unknown> = {
    pages: [{ title: "About", content: "We are a family bakery in Pune since 1990.", source_url: "https://acme.test/about" }],
    contacts: [{ phone: "+919800000001", name: "Ravi", consent_marketing: true, evidence: { form: "signup" } }],
    items: [1, 2, 3],
    missing_scopes: ["pages_manage_posts"],
    components: [{ type: "body", text: "Hello {{1}}" }],
    name: "order_update",
    order: { id: "A-1", status: "shipped", eta: "tomorrow" },
    fields: { phone_number: "+919800000002", full_name: "Meera" },
    evidence: { form: "checkout", at: NOW.toISOString() },
    referral: { source_id: "ad-1" },
    text: "what time do you open?",
    content: "Our bakery opens at 9 am and closes at 9 pm every day.",
    template_id: U(50),
    status: "REJECTED",
    crm_stage: "won",
    request: "erase",
    source: "lead_ads",
    score: 90,
    wave: 0,
    language: "en",
    category: "UTILITY",
  };
  const input: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(d.inputs ?? {})) {
    const base = t.replace(/!$/, "");
    input[k] = k in special ? special[k] : base === "uuid" ? U(500) : base === "date-time" ? iso(24) : base === "boolean" ? true : base === "integer" || base === "number" ? 1 : base === "object" ? {} : base === "array" || base === "string[]" ? [] : base.startsWith("enum:") ? base.slice(5).split("|")[0] : "test";
  }
  return input;
}

describe("every MX workflow runs on the engine against a scripted API", () => {
  const outcomes = new Map<string, { first: string; final: string; detail: string }>();
  const ok = ["succeeded", "blocked", "awaiting_approval", "waiting"];
  for (const d of MX_DEFS) {
    it(`${d.id} ${d.name}`, async () => {
      const api = fakeApi();
      const opts = { brandId: BRAND, input: sampleInput(d), trigger: d.trigger.type, api, now: () => NOW, sleep: async () => {}, runId: U(100) };
      let r: RunResult = await runWorkflow(d.id, opts);
      const seen = [r.status];
      // Follow approvals (approved) and waits until the run ends.
      for (let i = 0; i < 6 && (r.status === "awaiting_approval" || r.status === "waiting"); i++) {
        r = await runWorkflow(d.id, { ...opts, resume: { state: JSON.parse(JSON.stringify(r.state)), approval: r.approvalId ? { id: r.approvalId, status: "approved" } : undefined } });
        seen.push(r.status);
      }
      expect(r.status === "failed" ? `${r.error?.code}: ${r.error?.message}` : r.status).toSatisfy((s: string) => ok.includes(s));
      expect(api.calls[0]?.key, "prelude starts with brand context").toBe("brandGet");
      expect(api.calls.some((c) => c.key === "runPatch")).toBe(true);
      if (d.approvals?.length && seen.includes("awaiting_approval")) expect(r.status).not.toBe("awaiting_approval");
      outcomes.set(d.id, { first: seen[0]!, final: r.status, detail: r.error?.code ?? "" });
    });
  }

  it("reaches the workflow's own steps: most workflows succeed against plausible answers", () => {
    const final = [...outcomes.values()].map((o) => o.final);
    expect(outcomes.size).toBe(120);
    expect(final.filter((s) => s === "succeeded").length).toBeGreaterThanOrEqual(100);
    if (process.env.MIKXX_PRINT_OUTCOMES) console.log(JSON.stringify(Object.fromEntries(outcomes)));
    expect([...outcomes.values()].filter((o) => o.first === "awaiting_approval").length).toBeGreaterThanOrEqual(6);
  });
});
