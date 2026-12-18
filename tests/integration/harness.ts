import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { hashPassword } from "@mikxx/core";
import { buildApp } from "../../apps/api/src/app.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { Db } from "../../apps/api/src/db.ts";
import type { ConnectorGateway, Deps, EmailMessage, HttpMethod, HttpResult, SmtpSettings, MetaAdInsightRow, MetaAssetInfo, MetaGateway, MetaInsightPoint, MetaTokenInfo, SupportAI, SupportReply } from "../../apps/api/src/deps.ts";
import { MemoryJobQueue } from "../../apps/api/src/queues.ts";

export const OWNER_URL = process.env.TEST_DATABASE_OWNER_URL ?? "postgres://mikxx_owner:dev_owner_pw@localhost:5432/mikxx_test";
export const APP_URL = process.env.TEST_DATABASE_URL ?? `postgres://mikxx_app:dev_app_pw@localhost:5432/${new URL(OWNER_URL).pathname.slice(1)}`;

/** Records every Graph API call; returns deterministic ids. Never touches the network. */
export class FakeMetaGateway implements MetaGateway {
  calls: { method: string; args: unknown[] }[] = [];
  failNext: Error | null = null;
  private n = 0;
  private rec<T>(method: string, args: unknown[], value: T): Promise<T> {
    this.calls.push({ method, args });
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      return Promise.reject(e);
    }
    return Promise.resolve(value);
  }
  sendWhatsApp(...a: Parameters<MetaGateway["sendWhatsApp"]>) { return this.rec("sendWhatsApp", a, { messageId: `wamid.fake${++this.n}` }); }
  listTemplates(...a: Parameters<MetaGateway["listTemplates"]>) { return this.rec("listTemplates", a, []); }
  submitTemplate(...a: Parameters<MetaGateway["submitTemplate"]>) { return this.rec("submitTemplate", a, { id: `tmpl${++this.n}`, status: "PENDING" }); }
  publishPagePost(...a: Parameters<MetaGateway["publishPagePost"]>) { return this.rec("publishPagePost", a, { id: `post${++this.n}` }); }
  publishInstagramImage(...a: Parameters<MetaGateway["publishInstagramImage"]>) { return this.rec("publishInstagramImage", a, { id: `ig${++this.n}` }); }
  createPausedAdCampaign(...a: Parameters<MetaGateway["createPausedAdCampaign"]>) { return this.rec("createPausedAdCampaign", a, { id: `cmp${++this.n}` }); }
  updateAdCampaign(...a: Parameters<MetaGateway["updateAdCampaign"]>) { return this.rec("updateAdCampaign", a, { success: true }); }
  getLead(...a: Parameters<MetaGateway["getLead"]>) {
    return this.rec("getLead", a, { id: String(a[1]), created_time: new Date().toISOString(), field_data: [{ name: "full_name", values: ["Test Lead"] }, { name: "phone_number", values: ["+919811111111"] }] });
  }
  whoAmI(...a: Parameters<MetaGateway["whoAmI"]>) { return this.rec("whoAmI", a, { id: "fake-user" }); }

  // Phase 16 read-only fakes. Tests may override fields on these before a call.
  tokenInfo: MetaTokenInfo = { valid: true, granted: ["whatsapp_business_messaging", "whatsapp_business_management", "pages_read_engagement", "pages_manage_metadata", "instagram_basic", "instagram_manage_insights", "ads_read", "read_insights", "leads_retrieval", "business_management"], declined: [], expiresAt: null, type: "SYSTEM_USER", appId: "fake-app" };
  adInsights: MetaAdInsightRow[] = [];
  insightPoints: MetaInsightPoint[] = [];
  inspectToken(...a: Parameters<MetaGateway["inspectToken"]>) { return this.rec("inspectToken", a, this.tokenInfo); }
  getAssetInfo(...a: Parameters<MetaGateway["getAssetInfo"]>) {
    return this.rec<MetaAssetInfo>("getAssetInfo", a, { id: a[2], name: `Fake ${a[1]} ${a[2]}`, health: "ok", fields: { kind: a[1] } });
  }
  getAdInsightsDaily(...a: Parameters<MetaGateway["getAdInsightsDaily"]>) { return this.rec("getAdInsightsDaily", a, this.adInsights); }
  getPageInsights(...a: Parameters<MetaGateway["getPageInsights"]>) { return this.rec("getPageInsights", a, this.insightPoints); }
  getInstagramInsights(...a: Parameters<MetaGateway["getInstagramInsights"]>) { return this.rec("getInstagramInsights", a, this.insightPoints); }
  verifyApp(...a: Parameters<MetaGateway["verifyApp"]>) { return this.rec("verifyApp", a, { id: a[0], name: "Fake app" }); }
  subscribePageWebhooks(...a: Parameters<MetaGateway["subscribePageWebhooks"]>) { return this.rec("subscribePageWebhooks", a, { success: true }); }
}

/** Scripted AI for tests: returns the queued replies in order. */
export class FakeAI implements SupportAI {
  readonly available = true;
  replies: SupportReply[] = [];
  inputs: unknown[] = [];
  /** Per-call options (model, effort, brandId; apiKey when one resolved). */
  calls: { apiKey?: string; brandId?: string; model?: string; effort?: string }[] = [];
  /** Fake token counts reported with every reply (cost is estimated from these). */
  usage = { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0 };
  async generateSupportReply(input: unknown, opts: { apiKey?: string; brandId?: string; model?: string; effort?: string } = {}): Promise<SupportReply> {
    this.inputs.push(input);
    this.calls.push(opts);
    const r = this.replies.shift() ?? { reply: "Thanks, here is the answer.", intent: "faq", confidence: 0.9, needs_human: false, cited_doc_ids: [] };
    const model = opts.model ?? "claude-opus-5-5";
    return { ...r, usage: r.usage ?? { model_requested: model, model_served: model, request_id: `req_fake_${this.calls.length}`, ...this.usage, stop_reason: "end_turn", fallback_used: false } };
  }
}

/** Records every direct-connector call (HTTP, SMTP, Telegram). Never touches the network. */
export class FakeConnectorGateway implements ConnectorGateway {
  calls: { method: string; args: unknown[] }[] = [];
  /** Next HTTP answers (default 200 "ok"). */
  http: HttpResult[] = [];
  failNext: Error | null = null;
  telegramResults: Record<string, unknown> = { getMe: { id: 4242, is_bot: true, username: "mikxx_test_bot" }, setWebhook: true };
  private n = 0;
  private take<T>(method: string, args: unknown[], value: () => T): Promise<T> {
    this.calls.push({ method, args });
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      return Promise.reject(e);
    }
    return Promise.resolve(value());
  }
  /** Answers by URL (checked before the queue); return undefined to fall through. */
  route: ((method: HttpMethod, url: string, headers: Record<string, string>, body?: string) => HttpResult | undefined) | null = null;
  httpRequest(method: HttpMethod, url: string, headers: Record<string, string>, body?: string) {
    return this.take("httpRequest", [method, url, headers, body], () => this.route?.(method, url, headers, body) ?? this.http.shift() ?? { status: 200, body: "ok" });
  }
  smtpVerify(s: SmtpSettings) {
    return this.take("smtpVerify", [s], () => ({ ok: true as const }));
  }
  smtpSend(s: SmtpSettings, m: EmailMessage) {
    return this.take("smtpSend", [s, m], () => ({ messageId: `<fake${++this.n}@mikxx.test>`, accepted: 1, rejected: 0 }));
  }
  telegram(token: string, method: string, params: Record<string, unknown>) {
    return this.take("telegram", [token, method, params], () => (method === "sendMessage" ? { message_id: ++this.n } : this.telegramResults[method]));
  }
}

export interface Harness {
  app: FastifyInstance;
  deps: Deps;
  meta: FakeMetaGateway;
  ai: FakeAI;
  connectors: FakeConnectorGateway;
  queue: MemoryJobQueue;
  owner: pg.Pool;
  clock: { now: Date };
  close(): Promise<void>;
}

export const TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: APP_URL,
  JWT_SECRET: "test-secret-test-secret-test-secret-123",
  MIKXX_MASTER_KEY: randomBytes(32).toString("base64"),
  META_APP_SECRET: "test-app-secret",
  META_WEBHOOK_VERIFY_TOKEN: "test-verify-token",
  OUTBOUND_TRANSPORT: "meta",
} as const;

export async function startHarness(env: Record<string, string> = {}): Promise<Harness> {
  const config = loadConfig({ ...TEST_ENV, ...env } as NodeJS.ProcessEnv);
  const db = Db.connect(config.DATABASE_URL, 5);
  const meta = new FakeMetaGateway();
  const ai = new FakeAI();
  const connectors = new FakeConnectorGateway();
  const queue = new MemoryJobQueue();
  const clock = { now: new Date() };
  const deps: Deps = { config, db, meta, ai, connectors, queue, masterKey: Buffer.from(config.MIKXX_MASTER_KEY, "base64"), now: () => clock.now };
  const app = await buildApp({ deps });
  await app.ready();
  const owner = new pg.Pool({ connectionString: OWNER_URL, max: 2 });
  await resetDb(owner);
  return {
    app, deps, meta, ai, connectors, queue, owner, clock,
    async close() {
      await app.close();
      await db.close();
      await owner.end();
    },
  };
}

/** Empties every table except the global workflow catalog and settings. */
export async function resetDb(owner: pg.Pool): Promise<void> {
  const { rows } = await owner.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations','platform_settings','workflows')",
  );
  await owner.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  // CASCADE from users also empties platform_settings (updated_by FK): restore defaults.
  await owner.query(`INSERT INTO platform_settings (key, value) VALUES
      ('live_mode', 'false'), ('outbound_paused', 'false'),
      ('default_rate_limits', '{"wa_messages_per_second": 20, "marketing_per_contact_per_week": 2}')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = NULL`);
}

export async function createUser(h: Harness, email: string, opts: { superadmin?: boolean; password?: string } = {}) {
  const password = opts.password ?? "correct-horse-battery";
  const { rows } = await h.owner.query<{ id: string }>(
    "INSERT INTO users (email, name, password_hash, is_superadmin) VALUES ($1,$2,$3,$4) RETURNING id",
    [email, email.split("@")[0], hashPassword(password), opts.superadmin ?? false],
  );
  // Mint the session directly: the login route is rate limited (tested separately).
  const token = await h.app.jwt.sign({ sub: rows[0]!.id, email, name: email.split("@")[0], sa: opts.superadmin ?? false });
  return { id: rows[0]!.id, email, password, token };
}

export async function createBrand(h: Harness, slug: string) {
  const { rows } = await h.owner.query<{ id: string }>("INSERT INTO brands (slug, name) VALUES ($1,$2) RETURNING id", [slug, slug.toUpperCase()]);
  const id = rows[0]!.id;
  for (const p of ["whatsapp", "meta_graph", "meta_marketing", "anthropic"]) {
    await h.owner.query("INSERT INTO integrations (brand_id, provider) VALUES ($1,$2)", [id, p]);
  }
  await h.owner.query("INSERT INTO ad_budgets (brand_id) VALUES ($1)", [id]);
  return id;
}

export async function addMember(h: Harness, userId: string, brandId: string, role: string) {
  await h.owner.query("INSERT INTO brand_memberships (user_id, brand_id, role) VALUES ($1,$2,$3)", [userId, brandId, role]);
}

export function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}
