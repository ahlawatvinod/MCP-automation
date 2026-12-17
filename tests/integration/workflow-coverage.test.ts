import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EngineHost } from "../../apps/api/src/engine/host.ts";
import { MX_DEFS } from "../../workflows/engine/index.ts";
import catalog from "../../workflows/dist/catalog.json" with { type: "json" };
import { addMember, bearer, createBrand, createUser, resetDb, startHarness, type Harness } from "./harness.ts";

/**
 * Per-workflow coverage: every MX workflow runs once against the real API and Postgres with
 * valid sample input built from fixture records, so its steps execute instead of stopping at
 * input validation. Each outcome is recorded; with MIKXX_WRITE_REPORTS=1 the results are
 * written to reports/workflow-engine-results.json for scripts/workflow-status.ts.
 *
 * Integrations stay disabled, so every outbound path ends at the policy layer (dry run,
 * integration.disabled or an approval gate). Nothing reaches Meta or Anthropic.
 */
let h: Harness;
let host: EngineHost;
let brand: string;
const fx: Record<string, string> = {};

type Spec = { id: string; inputs?: { properties?: Record<string, { type?: string; format?: string; enum?: unknown[] }>; required?: string[] } };
const specs = new Map<string, Spec>(((Array.isArray(catalog) ? catalog : (catalog as { workflows: Spec[] }).workflows) as Spec[]).map((w) => [w.id, w]));

/** Inputs whose shape a name alone does not say; everything else comes from fixtures or the schema. */
const explicit = (): Record<string, Record<string, unknown>> => ({
  "MX-009": { pages: [{ title: "Shipping policy", content: "We ship within two working days across India.", source_url: "https://example.com/shipping" }] },
  "MX-011": { workflow_id: "MX-013", config: {} },
  "MX-012": { contacts: [{ phone: "+919800000101", name: "Import Test" }, { phone: "+919800000102" }] },
  "MX-021": { provider: "meta", missing_scopes: ["pages_read_engagement"] },
  "MX-023": { name: "order_update_test", category: "UTILITY", language: "en", components: [{ type: "BODY", text: "Your order {{1}} has shipped." }] },
  "MX-024": { template_id: fx.template, status: "REJECTED" },
  "MX-033": { lead_id: fx.lead, form_id: "form_cov_1", fields: { phone_number: "+919800000104", email: "form@example.com", full_name: "Form Lead" } },
  "MX-034": { post_id: "fb_post_1", comment_id: "fb_comment_1", text: "Is this in stock?" },
  "MX-035": { since: new Date(Date.now() - 86_400_000).toISOString() },
  "MX-041": { q: "shipping" },
  "MX-043": { title: "Returns", content: "Returns are accepted within seven days of delivery." },
  "MX-044": { document_id: fx.kbDoc, content: "Updated: returns are accepted within ten days of delivery." },
  "MX-051": { conversation_id: fx.conversation },
  "MX-054": { conversation_id: fx.conversation, order: { id: "ORD-1001", status: "shipped", eta: "tomorrow" } },
  "MX-058": { name: "Coverage campaign", template_id: fx.template, audience_filter: { tags: ["vip"] } },
  "MX-063": { phone: "+919800000001", cart_url: "https://example.com/cart/1" },
  "MX-067": { phone: "+919800000105", email: "web@example.com", name: "Web Lead", opt_in: false, page_url: "https://example.com/contact" },
  "MX-071": { lead_id: fx.lead, score: 90 },
  "MX-073": { brief: "Announce the monsoon sale", channel_account_id: fx.page },
  "MX-076": { comment_id: "ig_comment_1", text: "What are your store hours?" },
  "MX-080": { ad_account_id: fx.adAccount, name: "Coverage ad", objective: "OUTCOME_LEADS", daily_budget_minor: 50_000 },
  "MX-083": { ad_campaign_id: fx.adCampaign, daily_budget_minor: 60_000 },
  "MX-088": { phone: "+919800000103", name: "Upsert Test", source: "website" },
  "MX-089": { contactId: fx.contact, crm_stage: "qualified" },
  "MX-094": { contactId: fx.contact, crm_stage: "won" },
  "MX-103": { phone: "+919800000001", request: "export" },
  "MX-104": { contactId: fx.contact, purpose: "marketing", status: "granted", source: "checkout", evidence: { form: "checkout", ip: "203.0.113.5" } },
  "MX-119": { wave: 0 },
});

/** Fixture ids by input name. */
const byName = (): Record<string, unknown> => ({
  contactId: fx.contact, contact_id: fx.contact,
  conversation_id: fx.conversation, message_id: fx.message,
  template_id: fx.template, post_id: fx.post, lead_id: fx.lead,
  ad_campaign_id: fx.adCampaign, campaign_id: fx.campaign,
  document_id: fx.kbDoc, channel_account_id: fx.page, approval_id: fx.approval,
  ad_account_id: fx.adAccount, comment_id: "comment_1", content: "Sample content for the coverage run.",
  phone: "+919800000001", name: "coverage_sample", text: "Hello", title: "Sample", q: "shipping",
  crm_stage: "qualified", daily_budget_minor: 50_000, score: 80, source: "manual", brief: "Sample brief",
});

export function sampleInput(id: string): Record<string, unknown> {
  const e = explicit()[id];
  if (e) return e;
  const s = specs.get(id)?.inputs;
  const names = byName();
  const input: Record<string, unknown> = {};
  for (const k of s?.required ?? []) {
    if (k in names) input[k] = names[k];
    else {
      const p = s?.properties?.[k] ?? {};
      input[k] = p.enum?.[0] ?? (p.format === "date-time" ? new Date().toISOString() : p.type === "integer" || p.type === "number" ? 1 : p.type === "array" ? [] : p.type === "object" ? {} : p.type === "boolean" ? false : "sample");
    }
  }
  return input;
}

const one = async (sql: string, params: unknown[]) => String((await h.owner.query(sql, params)).rows[0].id);

beforeAll(async () => {
  h = await startHarness();
  await resetDb(h.owner);
  const sa = await createUser(h, "sa@coverage.test", { superadmin: true });
  const admin = await createUser(h, "admin@coverage.test");
  brand = await createBrand(h, "coverage");
  await addMember(h, admin.id, brand, "brand_admin");
  const sync = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(sa.token), payload: {} });
  expect(sync.statusCode).toBe(200);
  host = new EngineHost({ app: h.app, db: h.deps.db, queue: h.queue, now: () => h.clock.now, sleep: async () => undefined });

  fx.contact = await one("INSERT INTO contacts (brand_id, phone_e164, wa_id) VALUES ($1,'+919800000001','919800000001') RETURNING id", [brand]);
  fx.conversation = await one("INSERT INTO conversations (brand_id, contact_id) VALUES ($1,$2) RETURNING id", [brand, fx.contact]);
  fx.message = await one(
    "INSERT INTO messages (brand_id, contact_id, conversation_id, direction, kind, body, status) VALUES ($1,$2,$3,'inbound','text','{\"text\":\"Where is my order?\"}','received') RETURNING id",
    [brand, fx.contact, fx.conversation],
  );
  fx.template = await one(
    "INSERT INTO message_templates (brand_id, name, language, category, status, components) VALUES ($1,'coverage_offer','en','MARKETING','APPROVED','[{\"type\":\"BODY\",\"text\":\"Hi\"}]') RETURNING id",
    [brand],
  );
  fx.page = await one("INSERT INTO channel_accounts (brand_id, kind, external_id, display_name) VALUES ($1,'facebook_page','cov_page_1','Coverage page') RETURNING id", [brand]);
  fx.waba = await one("INSERT INTO channel_accounts (brand_id, kind, external_id, display_name) VALUES ($1,'waba','cov_waba_1','Coverage WABA') RETURNING id", [brand]);
  fx.adAccount = await one("INSERT INTO channel_accounts (brand_id, kind, external_id, display_name) VALUES ($1,'ad_account','act_cov_1','Coverage ads') RETURNING id", [brand]);
  fx.post = await one(
    "INSERT INTO social_posts (brand_id, channel_account_id, platform, content, created_by) VALUES ($1,$2,'facebook','Coverage post','coverage') RETURNING id",
    [brand, fx.page],
  );
  fx.lead = await one("INSERT INTO leads (brand_id, contact_id, source, score, payload) VALUES ($1,$2,'manual',70,$3) RETURNING id", [
    brand, fx.contact, { phone: "+919800000001", email: "lead@example.com", name: "Lead" },
  ]);
  fx.campaign = await one("INSERT INTO campaigns (brand_id, name, created_by, template_id, status) VALUES ($1,'Coverage campaign','coverage',$2,'approved') RETURNING id", [brand, fx.template]);
  fx.adCampaign = await one(
    "INSERT INTO ad_campaigns (brand_id, ad_account_id, name, objective, daily_budget_minor, created_by, status) VALUES ($1,$2,'Coverage ad','OUTCOME_LEADS',50000,'coverage','paused') RETURNING id",
    [brand, fx.adAccount],
  );
  fx.kbDoc = await one("INSERT INTO kb_documents (brand_id, title, status) VALUES ($1,'Shipping','draft') RETURNING id", [brand]);
  fx.approval = await one(
    `INSERT INTO approval_requests (brand_id, action, category, risk, title, payload, payload_hash, requested_by_kind, requested_by_id, required_approvals, expires_at)
     VALUES ($1,'social.publish','publish','medium','Coverage','{}','x','user','u',1, now() + interval '1 day') RETURNING id`,
    [brand],
  );
  for (const d of MX_DEFS)
    await h.owner.query(
      "INSERT INTO workflow_configs (brand_id, workflow_id, enabled) VALUES ($1,$2,true) ON CONFLICT (brand_id, workflow_id) DO UPDATE SET enabled = true",
      [brand, d.id],
    );
  // A CRM playbook so the stage workflows create their task instead of finishing early.
  await h.owner.query("UPDATE workflow_configs SET config = $3 WHERE brand_id = $1 AND workflow_id = ANY($2)", [
    brand, ["MX-089", "MX-094"], { playbook: { qualified: { task: "Call within a day", due_hours: 24 }, won: { task: "Send onboarding", due_hours: 48 } } },
  ]);
  h.queue.take();
});
afterAll(async () => h?.close());

describe("per-workflow coverage with sample input", () => {
  it("runs each of the 120 MX workflows past input validation and records its outcome", async () => {
    const results: Array<{ id: string; status: string; code: string | null; message: string | null; input_keys: string[] }> = [];
    for (const d of MX_DEFS) {
      const input = sampleInput(d.id);
      const runId = await host.startRun(brand, d.id, "manual", input);
      expect(runId, d.id).toBeTruthy();
      h.queue.take("workflows");
      const r = await host.executeRun(brand, runId!);
      results.push({ id: d.id, status: r?.status ?? "none", code: r?.error?.code ?? null, message: r?.error?.message?.slice(0, 200) ?? null, input_keys: Object.keys(input) });
    }
    expect(results).toHaveLength(120);

    const crashes = results.filter((r) => r.status === "failed" && /^(step\.error|engine\.)/.test(r.code ?? ""));
    expect(crashes.map((r) => `${r.id}: ${r.code} ${r.message}`)).toEqual([]);
    // Sample input is valid for every workflow: none stops at the input check.
    const rejected = results.filter((r) => r.code === "input.invalid");
    expect(rejected.map((r) => `${r.id}: ${r.message}`)).toEqual([]);
    // Integrations are disabled: nothing reached Meta beyond identity checks.
    expect(h.meta.calls.filter((c) => c.method !== "whoAmI")).toEqual([]);

    const counts = results.reduce<Record<string, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
    console.log("workflow coverage outcomes:", counts);
    if (process.env.MIKXX_WRITE_REPORTS === "1") {
      const file = resolve(import.meta.dirname, "../../reports/workflow-engine-results.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ generated_at: new Date().toISOString(), test: "tests/integration/workflow-coverage.test.ts", results }, null, 2)}\n`);
    }
  });
});
