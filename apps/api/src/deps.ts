import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

/**
 * Service contracts shared by routes, the worker and tests. Implementations:
 *  - MetaGateway: integrations/meta/gateway.ts (real Graph API over fetch)
 *  - SupportAI:   ai/claude.ts (Anthropic SDK); ai/unavailable.ts when no key is configured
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
    | { type: "template"; name: string; language: string; components?: unknown[] };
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
}

export interface SupportAI {
  readonly available: boolean;
  generateSupportReply(input: SupportReplyInput): Promise<SupportReply>;
}

export interface JobQueue {
  enqueue(queue: QueueName, name: string, data: Record<string, unknown>, opts?: { delayMs?: number; jobId?: string }): Promise<void>;
  close(): Promise<void>;
}

export type QueueName = "outbound" | "campaigns" | "webhooks" | "publishing" | "kb" | "workflows";

export interface Deps {
  config: Config;
  db: Db;
  meta: MetaGateway;
  ai: SupportAI;
  queue: JobQueue;
  masterKey: Buffer;
  now: () => Date;
}
