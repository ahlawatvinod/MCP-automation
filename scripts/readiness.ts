/**
 * Phase-wise launch readiness, computed only from evidence:
 *  - build:  files that must exist
 *  - tests:  test files that must have run with every test passing (reports/test-results.json)
 *  - checks: commands recorded by scripts/run-checks.ts (reports/checks.json)
 *  - live:   real integration results from scripts/verify-integrations.ts (reports/integration-verification.json)
 *  - signoff: owner decisions recorded in reports/signoffs.json ({"<key>": {"by": "...", "at": "..."}})
 * Missing evidence scores 0. Writes reports/readiness.json and docs/LAUNCH-READINESS.md.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = <T>(p: string, fallback: T): T => (existsSync(join(root, p)) ? (JSON.parse(readFileSync(join(root, p), "utf8")) as T) : fallback);

type Evidence =
  | { type: "build"; path: string }
  | { type: "tests"; file: string }
  | { type: "check"; key: string }
  | { type: "live"; key: string }
  | { type: "signoff"; key: string };
interface Item { label: string; weight: number; evidence: Evidence }
interface Phase { n: number; name: string; items: Item[] }

const b = (label: string, path: string, weight = 5): Item => ({ label, weight, evidence: { type: "build", path } });
const t = (label: string, file: string, weight = 15): Item => ({ label, weight, evidence: { type: "tests", file } });
const c = (label: string, key: string, weight = 10): Item => ({ label, weight, evidence: { type: "check", key } });
const l = (label: string, key: string, weight = 20): Item => ({ label, weight, evidence: { type: "live", key } });
const s = (label: string, key: string, weight = 10): Item => ({ label, weight, evidence: { type: "signoff", key } });

export const PHASES: Phase[] = [
  { n: 1, name: "Infrastructure", items: [b("Migrations", "db/migrations/0002_business.sql"), b("Compose stack", "docker-compose.yml"), b("HTTPS edge", "deploy/Caddyfile"), t("Isolation, auth, approvals", "tests/integration/foundation.test.ts", 25), c("Typecheck", "typecheck"), c("Compose config valid", "compose_config"), c("Container images build", "docker_build", 15), s("Production server, DNS and backups in place", "infra_ready", 20)] },
  { n: 2, name: "Meta Business integration", items: [b("Graph gateway", "apps/api/src/integrations/meta/gateway.ts"), b("Credential vault", "apps/api/src/services/credentials.ts"), t("Gateway contract tests", "tests/unit/meta-gateway.test.ts"), t("Credentials/channels/activation", "tests/integration/integrations.test.ts"), t("Vault crypto", "tests/unit/crypto.test.ts", 10), l("Live token check (whoAmI)", "meta.whoami", 30), s("Meta Business verification done", "meta_business_verified", 15)] },
  { n: 3, name: "WhatsApp setup", items: [b("Messaging service", "apps/api/src/services/messaging.ts"), t("Policy unit tests", "tests/unit/policy-messaging.test.ts"), t("Messaging integration", "tests/integration/messaging.test.ts"), l("Template list from WABA", "whatsapp.templates_list", 15), l("Test message to own number", "whatsapp.send_test", 25), s("Display name and number approved by Meta", "wa_number_approved", 10)] },
  { n: 4, name: "Webhook management", items: [b("Webhook route", "apps/api/src/routes/webhooks.ts"), t("Signature, idempotency, routing", "tests/integration/webhooks.test.ts", 30), l("Webhook verification handshake from Meta", "webhook.verified", 20), l("Real inbound event processed", "webhook.event_received", 20)] },
  { n: 5, name: "Claude MCP connection", items: [b("MCP server", "apps/mcp/src/server.ts"), b("MCP tool docs", "docs/MCP-TOOLS.md"), t("MCP tools", "tests/unit/mcp-tools.test.ts"), t("MCP end-to-end", "tests/integration/mcp.test.ts", 25), s("Connector added in Claude and used", "mcp_connected", 20)] },
  { n: 6, name: "AI knowledge base", items: [b("KB service", "apps/api/src/services/kb.ts"), t("KB tests", "tests/integration/kb.test.ts", 30), s("Brand knowledge loaded and reviewed", "kb_content_reviewed", 25)] },
  { n: 7, name: "Customer support automation", items: [b("Claude client", "apps/api/src/ai/claude.ts"), t("Escalation unit tests", "tests/unit/policy-approvals-budget.test.ts", 10), t("Support flow", "tests/integration/support.test.ts", 25), l("Live Claude structured reply", "anthropic.reply", 25), s("Escalation team staffed", "support_staffed", 15)] },
  { n: 8, name: "Marketing campaigns", items: [b("Campaign service", "apps/api/src/services/campaigns.ts"), t("Campaign tests", "tests/integration/campaigns.test.ts", 30), l("Approved MARKETING template exists", "whatsapp.marketing_template_approved", 15), s("Consent wording approved", "consent_wording", 15)] },
  { n: 9, name: "Lead generation", items: [b("Lead service", "apps/api/src/services/leads.ts"), t("Lead tests", "tests/integration/leads.test.ts", 30), l("Lead form read", "meta.lead_form_read", 20), s("Lead consent mapping confirmed", "lead_consent_mapping", 15)] },
  { n: 10, name: "Social media management", items: [b("Social service", "apps/api/src/services/social.ts"), t("Social tests", "tests/integration/social.test.ts", 30), l("Page and IG account readable", "meta.page_read", 20), l("Test post on a test page (approved)", "meta.test_publish", 15)] },
  { n: 11, name: "Advertising automation", items: [b("Ads service", "apps/api/src/services/ads.ts"), t("Budget unit tests", "tests/unit/policy-approvals-budget.test.ts", 10), t("Ads tests", "tests/integration/ads.test.ts", 25), l("Ad account readable", "meta.ad_account_read", 20), s("Spend caps decided by owner", "ad_caps_decided", 20)] },
  { n: 12, name: "CRM", items: [t("CRM and leads", "tests/integration/leads.test.ts", 40), t("Analytics", "tests/integration/analytics.test.ts", 30), b("CRM routes", "apps/api/src/routes/leads.ts", 10)] },
  { n: 13, name: "Superadmin dashboard", items: [b("Dashboard app", "apps/dashboard/src/main.tsx"), c("Dashboard builds", "dashboard_build", 30), c("Every page works against the real API (sign-in, 13 pages, Run now)", "dashboard_screens", 20), s("Admins onboarded", "admins_onboarded", 15)] },
  { n: 14, name: "Security", items: [b("Security model", "docs/SECURITY.md"), t("Crypto", "tests/unit/crypto.test.ts"), t("Isolation and approvals", "tests/integration/foundation.test.ts"), c("Dependency audit has no high/critical", "npm_audit"), s("Independent security review", "security_review", 25), s("MFA decision", "mfa_decision", 10)] },
  { n: 15, name: "Testing", items: [c("Full test suite green", "tests_all_green", 40), t("Workflow engine tests", "tests/unit/engine.test.ts", 20), l("Live verification suite run", "suite.completed", 30)] },
  { n: 16, name: "Workflows (120)", items: [b("Catalog", "workflows/dist/catalog.json"), b("Workflow docs", "docs/WORKFLOWS.md"), t("Catalog validation", "tests/unit/workflows.test.ts", 25), t("Engine runs every workflow", "tests/integration/engine.test.ts", 20), t("Registry API", "tests/integration/workflows.test.ts", 15), s("Workflows enabled per brand after review", "workflows_enabled", 15)] },
  { n: 17, name: "Production deployment", items: [b("Runbook", "docs/DEPLOYMENT.md"), b("Env template", ".env.example"), c("Images build", "docker_build", 10), c("Compose stack smoke test (migrate, API, MCP, worker engine run)", "compose_smoke", 10), s("Deployed with HTTPS", "deployed_https", 25), s("Live mode approved by two superadmins", "live_mode_approved", 30)] },
];

interface VitestJson { testResults?: { name: string; status: string; assertionResults: { status: string }[] }[] }

export function score() {
  const tests = readJson<VitestJson>("reports/test-results.json", {});
  const checks = readJson<Record<string, { ok: boolean }>>("reports/checks.json", {});
  const live = readJson<{ results?: Record<string, { ok: boolean; status?: string }> }>("reports/integration-verification.json", {}).results ?? {};
  const signoffs = readJson<Record<string, unknown>>("reports/signoffs.json", {});
  const fileResult = (file: string) => (tests.testResults ?? []).find((r) => relative(root, r.name) === file || r.name.endsWith(file));

  const met = (e: Evidence): { ok: boolean; note: string } => {
    switch (e.type) {
      case "build": return { ok: existsSync(join(root, e.path)), note: e.path };
      case "tests": {
        const r = fileResult(e.file);
        if (!r) return { ok: false, note: `${e.file}: not run` };
        const total = r.assertionResults.length;
        const passed = r.assertionResults.filter((a) => a.status === "passed").length;
        return { ok: total > 0 && passed === total, note: `${e.file}: ${passed}/${total}` };
      }
      case "check": return { ok: checks[e.key]?.ok === true, note: checks[e.key] ? (checks[e.key]!.ok ? "passed" : "failed") : "not run" };
      case "live": return { ok: live[e.key]?.ok === true, note: !live[e.key] || live[e.key]!.status === "skipped" ? "not run: no credentials" : live[e.key]!.ok ? "verified live" : "failed live" };
      case "signoff": return { ok: e.key in signoffs, note: e.key in signoffs ? "signed off" : "awaiting owner" };
    }
  };

  return PHASES.map((p) => {
    const items = p.items.map((i) => ({ ...i, ...met(i.evidence) }));
    const total = items.reduce((a, i) => a + i.weight, 0);
    const got = items.filter((i) => i.ok).reduce((a, i) => a + i.weight, 0);
    const engineering = items.filter((i) => i.evidence.type !== "live" && i.evidence.type !== "signoff");
    const engTotal = engineering.reduce((a, i) => a + i.weight, 0);
    const engGot = engineering.filter((i) => i.ok).reduce((a, i) => a + i.weight, 0);
    return {
      phase: p.n,
      name: p.name,
      score: Math.round((got / total) * 100),
      engineering_score: engTotal ? Math.round((engGot / engTotal) * 100) : 100,
      launch_ready: items.every((i) => i.ok),
      items: items.map((i) => ({ label: i.label, type: i.evidence.type, weight: i.weight, ok: i.ok, note: i.note })),
    };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const phases = score();
  mkdirSync(join(root, "reports"), { recursive: true });
  const overall = Math.round(phases.reduce((a, p) => a + p.score, 0) / phases.length);
  const engOverall = Math.round(phases.reduce((a, p) => a + p.engineering_score, 0) / phases.length);
  writeFileSync(join(root, "reports/readiness.json"), JSON.stringify({ generated_at: new Date().toISOString(), overall, engineering_overall: engOverall, phases }, null, 2));
  const icon = (ok: boolean) => (ok ? "yes" : "**no**");
  const md = [
    "# Launch readiness by phase",
    "",
    `Generated ${new Date().toISOString()} by \`npm run readiness\` from evidence in \`reports/\`. Nothing here is self-reported.`,
    "",
    "- **Score** counts everything, including live integration tests and owner sign-offs.",
    "- **Engineering** counts only code, automated tests and build checks.",
    "",
    `Overall: **${overall}%** launch readiness, **${engOverall}%** engineering.`,
    "",
    "| # | Phase | Score | Engineering | Launch ready | Missing |",
    "|---|---|---|---|---|---|",
    ...phases.map((p) => `| ${p.phase} | ${p.name} | ${p.score}% | ${p.engineering_score}% | ${icon(p.launch_ready)} | ${p.items.filter((i) => !i.ok).map((i) => `${i.label} (${i.note})`).join("; ") || "—"} |`),
    "",
  ].join("\n");
  writeFileSync(join(root, "docs/LAUNCH-READINESS.md"), md);
  console.log(md);
}
