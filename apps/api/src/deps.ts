import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

/**
 * Service contracts shared by routes, the worker and tests. Implementations:
 *  - MetaGateway: integrations/meta/gateway.ts (real Graph API over fetch)
 *  - SupportAI:   ai/claude.ts (Anthropic SDK, key per brand: services/ai-support.ts); ai/unavailable.ts
 *  - JobQueue:    queues.ts (BullMQ on Redis); tests use an in-memory queue
 * Tests inject fakes through buildApp({ deps }).
 */

export interface MetaCredentials {
  accessToken: string;
}

export interface WhatsAppSendInput {
  phoneNumberId: string;
  to: string; // E.164 without "+" is what Meta expects; gateway handles conversion
  message:
    | { type: "text"; text: string; previewUrl?: boolean }
    | { type: "template"; name: string; language: string; components?: unknown[] }
    | { type: "image" | "video" | "document"; link: string; caption?: string; filename?: string };
}

export interface MetaGateway {
  sendWhatsApp(creds: MetaCredentials, input: WhatsAppSendInput): Promise<{ messageId: string }>;
  listTemplates(creds: MetaCredentials, wabaId: string): Promise<{ name: string; language: string; category: string; status: string; id: string; components: unknown[] }[]>;
  submitTemplate(creds: MetaCredentials, wabaId: string, template: { name: string; language: string; category: string; components: unknown[] }): Promise<{ id: string; status: string }>;
  publishPagePost(creds: MetaCredentials, pageId: string, post: { message: string; link?: string }): Promise<{ id: string }>;
  publishInstagramImage(creds: MetaCredentials, igUserId: string, post: { imageUrl: string; caption: string }): Promise<{ id: string }>;
  /** Always creates the campaign with status PAUSED. */
  createPausedAdCampaign(creds: MetaCredentials, adAccountId: string, c: { name: string; objective: string; dailyBudgetMinor: number }): Promise<{ id: string }>;
  updateAdCampaign(creds: MetaCredentials, campaignId: string, update: { dailyBudgetMinor?: number; status?: "ACTIVE" | "PAUSED" }): Promise<{ success: boolean }>;
  getLead(creds: MetaCredentials, leadId: string): Promise<{ id: string; created_time: string; field_data: { name: string; values: string[] }[]; form_id?: string }>;
  /** Cheap authenticated call used by integration tests: GET /me or /debug_token. */
  whoAmI(creds: MetaCredentials): Promise<{ id: string; name?: string }>;

  // --- Read-only account health, permissions and insights (phase 16) ---------------------
  /** GET /me/permissions (+ /debug_token when an app token is given): what the token may do. */
  inspectToken(creds: MetaCredentials, appAccessToken?: string): Promise<MetaTokenInfo>;
  /** Current details of one connected asset (name, status, review state, limits). Read-only. */
  getAssetInfo(creds: MetaCredentials, kind: MetaAssetKind, externalId: string): Promise<MetaAssetInfo>;
  /** Daily ad insights per campaign for an ad account (act_ prefix added by the gateway). Read-only. */
  getAdInsightsDaily(creds: MetaCredentials, adAccountId: string, since: string, until: string): Promise<MetaAdInsightRow[]>;
  /** Page insights (daily). Read-only. */
  getPageInsights(creds: MetaCredentials, pageId: string, metrics: string[], since: string, until: string): Promise<MetaInsightPoint[]>;
  /** Instagram professional account insights (daily). Read-only. */
  getInstagramInsights(creds: MetaCredentials, igUserId: string, metrics: string[], since: string, until: string): Promise<MetaInsightPoint[]>;
  /** GET /{app-id} with the app access token: proves the app id + secret pair is valid. */
  verifyApp(appId: string, appSecret: string): Promise<{ id: string; name: string }>;
  /** WRITE: POST /{page-id}/subscribed_apps. Callers must hold an executed approval. */
  subscribePageWebhooks(creds: MetaCredentials, pageId: string, fields: string[]): Promise<{ success: boolean }>;
}

export type MetaAssetKind = "waba" | "whatsapp_phone" | "facebook_page" | "instagram_account" | "ad_account" | "lead_form" | "business";

export interface MetaTokenInfo {
  valid: boolean;
  granted: string[];
  declined: string[];
  expiresAt: string | null; // ISO; null = never expires (system user token) or unknown
  type: string | null; // USER, PAGE, SYSTEM_USER, APP ... when debug_token was available
  appId: string | null;
}

export interface MetaAssetInfo {
  id: string;
  name: string | null;
  /** Normalised health: ok, restricted (limited but usable), disabled (unusable), unknown. */
  health: "ok" | "restricted" | "disabled" | "unknown";
  /** Provider fields worth showing (status codes, quality rating, currency, spend cap...). No tokens. */
  fields: Record<string, unknown>;
}

export interface MetaAdInsightRow {
  campaignId: string | null;
  campaignName: string | null;
  day: string; // YYYY-MM-DD in the ad account's timezone
  currency: string;
  spendMinor: number; // minor units (paise, cents)
  impressions: number;
  clicks: number;
  leads: number;
}

export interface MetaInsightPoint {
  metric: string;
  day: string; // YYYY-MM-DD
  value: number;
}

export interface SupportReplyInput {
  brandName: string;
  brandVoice?: string;
  locale?: string;
  history: { role: "customer" | "business"; text: string }[];
  knowledge: { id: string; title: string; content: string }[];
}

export interface SupportReply {
  reply: string;
  intent: string;
  confidence: number;
  needs_human: boolean;
  cited_doc_ids: string[];
  /** What the call used, as reported by the API (absent from implementations that make no call). */
  usage?: SupportUsage;
  /** Why the model stopped when no usable answer came back (refusal, max_tokens, no_output). */
  stop?: "refusal" | "max_tokens" | "no_output" | null;
}

export interface SupportUsage {
  model_requested: string;
  /** Model that actually answered (differs when a server-side fallback ran). */
  model_served: string | null;
  request_id: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  stop_reason: string | null;
  fallback_used: boolean;
}

/** Per-call choices resolved per brand (services/ai-support.ts). The key is never logged. */
export interface SupportCallOptions {
  apiKey?: string;
  brandId?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

export interface SupportAI {
  readonly available: boolean;
  /** True when the implementation calls Anthropic and therefore needs a resolved API key. */
  readonly needsKey?: boolean;
  generateSupportReply(input: SupportReplyInput, opts?: SupportCallOptions): Promise<SupportReply>;
}

export interface JobQueue {
  enqueue(queue: QueueName, name: string, data: Record<string, unknown>, opts?: { delayMs?: number; jobId?: string }): Promise<void>;
  close(): Promise<void>;
}

export type QueueName = "outbound" | "campaigns" | "webhooks" | "publishing" | "kb" | "workflows" | "meta";

export interface Deps {
  config: Config;
  db: Db;
  meta: MetaGateway;
  ai: SupportAI;
  queue: JobQueue;
  masterKey: Buffer;
  now: () => Date;
}
