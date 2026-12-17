/**
 * Pilot brand check (read-only). Reports, for one brand (default slug "mikxx"):
 *  - safety holds: public sending, publishing and ad spend are still off unless people approved
 *    them (each must hold during the pilot until its go-live gate passes)
 *  - go-live gates: the evidence needed before any of those is switched on
 * It never changes anything. Writes reports/pilot-<slug>.json and docs/PILOT-<SLUG>.md.
 *
 *   DATABASE_OWNER_URL=postgres://mikxx_owner:...@host/mikxx [PILOT_BRAND_SLUG=mikxx] npm run pilot:check
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = <T>(p: string, fallback: T): T => (existsSync(join(root, p)) ? (JSON.parse(readFileSync(join(root, p), "utf8")) as T) : fallback);

export interface PilotSnapshot {
  brand: { id: string; slug: string; name: string; website_url: string | null } | null;
  outboundTransport: string;
  integrations: Array<{ provider: string; activation_state: string; status: string; live_approved: boolean }>;
  adBudget: { daily_cap_minor: number; monthly_cap_minor: number } | null;
  publishedPosts: number;
  runningCampaigns: number;
  activeAdCampaigns: number;
  outboundWorkflowsEnabled: string[];
  superadmins: number;
  consentPolicy: boolean;
  approvedKbDocs: number;
  approvedTemplates: { utility: number; marketing: number };
  liveChecks: Record<string, { ok: boolean; status: string }>;
  workflowTests: { failed: number; not_run: number; total: number } | null;
  signoffs: Record<string, { by: string; at: string }>;
}

export interface Gate { key: string; label: string; ok: boolean; detail: string }

/** Workflow integrations that reach the public (messages, posts, ads). */
const OUTBOUND = new Set(["whatsapp", "meta_graph", "meta_marketing"]);
export const isOutbound = (integrations: string[]) => integrations.some((i) => OUTBOUND.has(i));

export function evaluatePilot(s: PilotSnapshot): { safety: Gate[]; golive: Gate[] } {
  const live = (k: string) => s.liveChecks[k]?.ok === true && s.liveChecks[k]?.status === "passed";
  const liveIntegrations = s.integrations.filter((i) => i.activation_state === "live");
  const safety: Gate[] = [
    { key: "brand", label: "Pilot brand record exists", ok: Boolean(s.brand), detail: s.brand ? `${s.brand.name} (${s.brand.slug}) ${s.brand.website_url ?? "no website set"}` : "not created: run npm run db:seed with SEED_BRAND_SLUG" },
    { key: "transport", label: "Outbound transport is dry_run", ok: s.outboundTransport === "dry_run", detail: `OUTBOUND_TRANSPORT=${s.outboundTransport}` },
    {
      key: "integrations_not_live", label: "No integration live without two-person approval",
      ok: liveIntegrations.every((i) => i.live_approved),
      detail: s.integrations.map((i) => `${i.provider}: ${i.activation_state}/${i.status}`).join(", ") || "none",
    },
    { key: "ad_spend_zero", label: "Ad spend caps are zero", ok: !s.adBudget || (s.adBudget.daily_cap_minor === 0 && s.adBudget.monthly_cap_minor === 0), detail: s.adBudget ? `daily ${s.adBudget.daily_cap_minor}, monthly ${s.adBudget.monthly_cap_minor} (minor units)` : "no budget row (no spend possible)" },
    { key: "nothing_published", label: "No social posts published", ok: s.publishedPosts === 0, detail: `${s.publishedPosts} published` },
    { key: "no_campaigns_running", label: "No WhatsApp campaign running", ok: s.runningCampaigns === 0, detail: `${s.runningCampaigns} running` },
    { key: "no_ads_active", label: "No ad campaign active", ok: s.activeAdCampaigns === 0, detail: `${s.activeAdCampaigns} active` },
    {
      key: "outbound_workflows_off", label: "Outbound workflows stay off until their integration is live",
      ok: s.outboundWorkflowsEnabled.length === 0 || liveIntegrations.length > 0,
      detail: s.outboundWorkflowsEnabled.length ? `enabled: ${s.outboundWorkflowsEnabled.join(", ")}` : "none enabled",
    },
  ];
  const golive: Gate[] = [
    { key: "second_superadmin", label: "Second superadmin exists (two-person approvals)", ok: s.superadmins >= 2, detail: `${s.superadmins} superadmin(s)` },
    { key: "consent_policy", label: "Consent policy recorded for the brand", ok: s.consentPolicy, detail: s.consentPolicy ? "recorded" : "not recorded (setup wizard: Consent policies)" },
    { key: "kb_reviewed", label: "Knowledge base has person-approved documents", ok: s.approvedKbDocs >= 5, detail: `${s.approvedKbDocs} approved (5 needed)` },
    { key: "templates", label: "Approved UTILITY and MARKETING templates", ok: s.approvedTemplates.utility > 0 && s.approvedTemplates.marketing > 0, detail: `UTILITY ${s.approvedTemplates.utility}, MARKETING ${s.approvedTemplates.marketing}` },
    { key: "workflow_tests", label: "Every workflow passed its automated run", ok: Boolean(s.workflowTests) && s.workflowTests!.failed === 0 && s.workflowTests!.not_run === 0, detail: s.workflowTests ? `${s.workflowTests.failed} failed, ${s.workflowTests.not_run} not run of ${s.workflowTests.total}` : "no reports/workflow-status.json" },
    { key: "live_meta", label: "Live Meta token check passed", ok: live("meta.whoami"), detail: s.liveChecks["meta.whoami"]?.status ?? "not run" },
    { key: "live_whatsapp", label: "Live WhatsApp checks passed (templates, approved test send)", ok: live("whatsapp.templates_list") && live("whatsapp.send_test"), detail: `templates ${s.liveChecks["whatsapp.templates_list"]?.status ?? "not run"}, test send ${s.liveChecks["whatsapp.send_test"]?.status ?? "not run"}` },
    { key: "live_webhook", label: "Real inbound webhook processed", ok: live("webhook.event_received"), detail: s.liveChecks["webhook.event_received"]?.status ?? "not run" },
    { key: "live_anthropic", label: "Live Claude reply check passed", ok: live("anthropic.reply"), detail: s.liveChecks["anthropic.reply"]?.status ?? "not run" },
    { key: "signoff", label: "Owner sign-off for the pilot go-live", ok: Boolean(s.signoffs.pilot_go_live), detail: s.signoffs.pilot_go_live ? `${s.signoffs.pilot_go_live.by} at ${s.signoffs.pilot_go_live.at}` : "reports/signoffs.json has no pilot_go_live" },
  ];
  return { safety, golive };
}

async function snapshot(url: string, slug: string): Promise<PilotSnapshot> {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as T[];
    const n = async (sql: string, p: unknown[] = []) => Number((await q<{ n: string }>(sql, p))[0]?.n ?? 0);
    const [brand] = await q<{ id: string; slug: string; name: string; website_url: string | null; settings: Record<string, unknown> }>("SELECT id, slug, name, website_url, settings FROM brands WHERE slug = $1", [slug]);
    const id = brand?.id ?? "00000000-0000-0000-0000-000000000000";
    const catalog = readJson<Array<{ id: string; integrations: string[] }> | { workflows: Array<{ id: string; integrations: string[] }> }>("workflows/dist/catalog.json", []);
    const outboundIds = (Array.isArray(catalog) ? catalog : catalog.workflows).filter((w) => isOutbound(w.integrations)).map((w) => w.id);
    const tableExists = async (t: string) => (await n("SELECT count(*) AS n FROM information_schema.tables WHERE table_name = $1", [t])) > 0;
    const consentFromTable = (await tableExists("consent_policies")) ? (await n("SELECT count(*) AS n FROM consent_policies WHERE brand_id = $1", [id])) > 0 : false;
    const status = readJson<{ summary?: { total: number; automated_test: Record<string, number> } }>("reports/workflow-status.json", {});
    return {
      brand: brand ? { id: brand.id, slug: brand.slug, name: brand.name, website_url: brand.website_url } : null,
      outboundTransport: process.env.OUTBOUND_TRANSPORT ?? "dry_run",
      integrations: await q(
        `SELECT i.provider, i.activation_state, i.status,
                COALESCE((SELECT a.status IN ('approved','executed') FROM approval_requests a WHERE a.id = i.live_approval_id), false) AS live_approved
           FROM integrations i WHERE i.brand_id = $1 ORDER BY i.provider`,
        [id],
      ),
      adBudget: (await q<{ daily_cap_minor: string; monthly_cap_minor: string }>("SELECT daily_cap_minor, monthly_cap_minor FROM ad_budgets WHERE brand_id = $1", [id])).map((r) => ({ daily_cap_minor: Number(r.daily_cap_minor), monthly_cap_minor: Number(r.monthly_cap_minor) }))[0] ?? null,
      publishedPosts: await n("SELECT count(*) AS n FROM social_posts WHERE brand_id = $1 AND status = 'published'", [id]),
      runningCampaigns: await n("SELECT count(*) AS n FROM campaigns WHERE brand_id = $1 AND status = 'running'", [id]),
      activeAdCampaigns: await n("SELECT count(*) AS n FROM ad_campaigns WHERE brand_id = $1 AND status = 'active'", [id]),
      outboundWorkflowsEnabled: (await q<{ workflow_id: string }>("SELECT workflow_id FROM workflow_configs WHERE brand_id = $1 AND enabled AND workflow_id = ANY($2) ORDER BY workflow_id", [id, outboundIds])).map((r) => r.workflow_id),
      superadmins: await n("SELECT count(*) AS n FROM users WHERE is_superadmin"),
      consentPolicy: consentFromTable || Boolean((brand?.settings as { consent_policy?: unknown } | undefined)?.consent_policy),
      approvedKbDocs: await n("SELECT count(*) AS n FROM kb_documents WHERE brand_id = $1 AND status = 'published' AND approved_by IS NOT NULL", [id]),
      approvedTemplates: {
        utility: await n("SELECT count(*) AS n FROM message_templates WHERE brand_id = $1 AND status = 'APPROVED' AND category = 'UTILITY'", [id]),
        marketing: await n("SELECT count(*) AS n FROM message_templates WHERE brand_id = $1 AND status = 'APPROVED' AND category = 'MARKETING'", [id]),
      },
      liveChecks: readJson<{ results: Record<string, { ok: boolean; status: string }> }>("reports/integration-verification.json", { results: {} }).results,
      workflowTests: status.summary ? { failed: status.summary.automated_test.failed ?? 0, not_run: status.summary.automated_test.not_run ?? 0, total: status.summary.total } : null,
      signoffs: readJson<Record<string, { by: string; at: string }>>("reports/signoffs.json", {}),
    };
  } finally {
    await db.end();
  }
}

async function main() {
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) throw new Error("Set DATABASE_OWNER_URL (owner role, read-only use)");
  const slug = process.env.PILOT_BRAND_SLUG ?? "mikxx";
  const s = await snapshot(url, slug);
  const { safety, golive } = evaluatePilot(s);
  const at = new Date().toISOString();
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(join(root, `reports/pilot-${slug}.json`), `${JSON.stringify({ generated_at: at, slug, safety, golive }, null, 2)}\n`);
  const row = (g: Gate) => `| ${g.ok ? "✅" : "❌"} | ${g.label} | ${g.detail.replace(/\|/g, "/")} |`;
  const md = [
    `# Pilot check: ${s.brand?.name ?? slug}`,
    "",
    `Generated ${at} by \`npm run pilot:check\` (read-only). See docs/PILOT-AND-ROLLOUT.md for the plan.`,
    "",
    "## Safety holds (must all be ✅ during the pilot)",
    "",
    "| | Hold | Now |",
    "|---|---|---|",
    ...safety.map(row),
    "",
    "## Go-live gates (all ✅ before any public sending, publishing or ad spend)",
    "",
    "| | Gate | Now |",
    "|---|---|---|",
    ...golive.map(row),
    "",
  ].join("\n");
  writeFileSync(join(root, `docs/PILOT-${slug.toUpperCase()}.md`), md);
  for (const g of [...safety, ...golive]) console.log(`${g.ok ? "OK  " : "OPEN"} ${g.label}: ${g.detail}`);
  if (safety.some((g) => !g.ok)) process.exitCode = 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
