/**
 * Live integration verification. Every check calls the real service with the credentials
 * in VERIFY_* variables (see .env.example). A check without credentials is "skipped", which
 * readiness never counts as passed. Results: reports/integration-verification.json.
 *
 * Read-only by default. The two checks that change something outside need an explicit opt-in:
 *   VERIFY_ALLOW_SEND=yes      sends ONE utility/test message to VERIFY_WHATSAPP_TEST_RECIPIENT (your own number)
 *   VERIFY_ALLOW_PUBLISH=yes   publishes ONE post to VERIFY_TEST_PAGE_ID (a test Page you own), then deletes it
 * Never creates ads, never changes budgets, never sends to customers.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import pg from "pg";
import { GraphMetaGateway } from "../apps/api/src/integrations/meta/gateway.ts";
import { ClaudeSupportAI } from "../apps/api/src/ai/claude.ts";

type Result = { ok: boolean; status: "passed" | "failed" | "skipped"; detail: string; at: string };
const results: Record<string, Result> = {};
const env = process.env;
const graph = new GraphMetaGateway({ baseUrl: env.META_GRAPH_BASE_URL ?? "https://graph.facebook.com", version: env.META_GRAPH_VERSION ?? "v24.0", maxRetries: 1 });
const token = env.VERIFY_META_ACCESS_TOKEN;
const creds = token ? { accessToken: token } : null;

const redact = (s: string) => (token ? s.split(token).join("[token]") : s);
async function check(key: string, needs: (string | undefined)[], why: string, fn: () => Promise<string>) {
  const at = new Date().toISOString();
  if (needs.some((v) => !v)) {
    results[key] = { ok: false, status: "skipped", detail: `skipped: ${why}`, at };
  } else {
    try {
      results[key] = { ok: true, status: "passed", detail: redact(await fn()), at };
    } catch (e) {
      results[key] = { ok: false, status: "failed", detail: redact((e as Error).message).slice(0, 400), at };
    }
  }
  const r = results[key]!;
  console.log(`${r.status.toUpperCase().padEnd(7)} ${key}: ${r.detail}`);
}

await check("meta.whoami", [token], "VERIFY_META_ACCESS_TOKEN not set", async () => {
  const me = await graph.whoAmI(creds!);
  return `token valid for id ${me.id}`;
});

let templates: Awaited<ReturnType<GraphMetaGateway["listTemplates"]>> = [];
await check("whatsapp.templates_list", [token, env.VERIFY_WHATSAPP_WABA_ID], "WABA id or token not set", async () => {
  templates = await graph.listTemplates(creds!, env.VERIFY_WHATSAPP_WABA_ID!);
  return `${templates.length} templates`;
});
await check("whatsapp.marketing_template_approved", [token, env.VERIFY_WHATSAPP_WABA_ID], "WABA id or token not set", async () => {
  const t = templates.find((x) => x.category === "MARKETING" && x.status === "APPROVED");
  if (!t) throw new Error("no APPROVED MARKETING template on this WABA");
  return `approved: ${t.name} (${t.language})`;
});

await check(
  "whatsapp.send_test",
  [token, env.VERIFY_WHATSAPP_PHONE_NUMBER_ID, env.VERIFY_WHATSAPP_TEST_RECIPIENT, env.VERIFY_ALLOW_SEND === "yes" ? "y" : undefined],
  "needs phone number id, test recipient and VERIFY_ALLOW_SEND=yes",
  async () => {
    // hello_world is Meta's pre-approved sample template on new WABAs; override with VERIFY_TEST_TEMPLATE.
    const name = env.VERIFY_TEST_TEMPLATE ?? "hello_world";
    const r = await graph.sendWhatsApp(creds!, { phoneNumberId: env.VERIFY_WHATSAPP_PHONE_NUMBER_ID!, to: env.VERIFY_WHATSAPP_TEST_RECIPIENT!, message: { type: "template", name, language: env.VERIFY_TEST_TEMPLATE_LANG ?? "en_US" } });
    return `sent template ${name}, wamid ${r.messageId.slice(0, 12)}…`;
  },
);

await check("meta.page_read", [token, env.VERIFY_FACEBOOK_PAGE_ID], "Page id or token not set", async () => {
  const p = await graph.client.request<{ id: string; name?: string }>("GET", env.VERIFY_FACEBOOK_PAGE_ID!, token!, undefined, { fields: "id,name" });
  let ig = "";
  if (env.VERIFY_INSTAGRAM_USER_ID) {
    const u = await graph.client.request<{ id: string; username?: string }>("GET", env.VERIFY_INSTAGRAM_USER_ID, token!, undefined, { fields: "id,username" });
    ig = `, Instagram @${u.username ?? u.id}`;
  }
  return `Page ${p.name ?? p.id}${ig}`;
});

await check("meta.lead_form_read", [token, env.VERIFY_LEAD_FORM_ID], "VERIFY_LEAD_FORM_ID not set", async () => {
  const f = await graph.client.request<{ id: string; name?: string; status?: string }>("GET", env.VERIFY_LEAD_FORM_ID!, token!, undefined, { fields: "id,name,status" });
  return `form ${f.name ?? f.id} (${f.status ?? "?"})`;
});

await check("meta.ad_account_read", [token, env.VERIFY_AD_ACCOUNT_ID], "ad account id or token not set", async () => {
  const id = env.VERIFY_AD_ACCOUNT_ID!.startsWith("act_") ? env.VERIFY_AD_ACCOUNT_ID! : `act_${env.VERIFY_AD_ACCOUNT_ID}`;
  const a = await graph.client.request<{ id: string; name?: string; account_status?: number; currency?: string }>("GET", id, token!, undefined, { fields: "id,name,account_status,currency" });
  return `ad account ${a.name ?? a.id}, status ${a.account_status}, ${a.currency} (read only)`;
});

await check(
  "meta.test_publish",
  [token, env.VERIFY_TEST_PAGE_ID, env.VERIFY_ALLOW_PUBLISH === "yes" ? "y" : undefined],
  "needs VERIFY_TEST_PAGE_ID (a test Page) and VERIFY_ALLOW_PUBLISH=yes",
  async () => {
    const post = await graph.publishPagePost(creds!, env.VERIFY_TEST_PAGE_ID!, { message: `Mikxx integration check ${new Date().toISOString()}` });
    await graph.client.request("DELETE", post.id, token!);
    return `published and deleted ${post.id}`;
  },
);

await check("anthropic.reply", [env.ANTHROPIC_API_KEY], "ANTHROPIC_API_KEY not set", async () => {
  const ai = new ClaudeSupportAI({ apiKey: env.ANTHROPIC_API_KEY, model: env.CLAUDE_MODEL ?? "claude-opus-5-5", effort: "low" });
  const r = await ai.generateSupportReply({
    brandName: "Verification Brand",
    history: [{ role: "customer", text: "What are your opening hours?" }],
    knowledge: [{ id: "doc1", title: "Hours", content: "We are open 10am to 7pm, Monday to Saturday." }],
  });
  if (!r.reply) throw new Error("empty reply");
  return `intent ${r.intent}, confidence ${r.confidence}, needs_human ${r.needs_human}`;
});

// Webhooks: Meta only delivers events after the callback URL passed its verification handshake,
// so a signature-verified Meta event stored by the deployed API proves both.
await check("webhook.event_received", [env.VERIFY_DATABASE_OWNER_URL], "VERIFY_DATABASE_OWNER_URL (deployed DB, owner role) not set", async () => {
  const pool = new pg.Pool({ connectionString: env.VERIFY_DATABASE_OWNER_URL, max: 1 });
  try {
    const { rows } = await pool.query<{ n: string; last: Date | null }>("SELECT count(*) AS n, max(received_at) AS last FROM webhook_events WHERE provider = 'meta'");
    const n = Number(rows[0]?.n ?? 0);
    if (n === 0) throw new Error("no Meta webhook events received yet");
    return `${n} Meta events, last ${rows[0]!.last?.toISOString()}`;
  } finally {
    await pool.end();
  }
});
results["webhook.verified"] = { ...results["webhook.event_received"]!, detail: `derived from webhook.event_received: ${results["webhook.event_received"]!.detail}` };

const ran = Object.values(results).filter((r) => r.status !== "skipped");
results["suite.completed"] = {
  ok: ran.length > 0 && ran.every((r) => r.ok),
  status: ran.length === 0 ? "skipped" : ran.every((r) => r.ok) ? "passed" : "failed",
  detail: `${ran.filter((r) => r.ok).length}/${ran.length} live checks passed, ${Object.keys(results).length - ran.length} skipped`,
  at: new Date().toISOString(),
};
console.log(results["suite.completed"].detail);

mkdirSync(new URL("../reports", import.meta.url), { recursive: true });
writeFileSync(new URL("../reports/integration-verification.json", import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), graph_version: env.META_GRAPH_VERSION ?? "v24.0", results }, null, 2) + "\n");
