import type { SupportAI, SupportReply } from "../deps.ts";

/**
 * Used when no Anthropic credential is configured. It never invents a reply: every
 * conversation is routed to a human, so customers are not left with fake AI answers.
 */
export class UnavailableAI implements SupportAI {
  readonly available = false;
  async generateSupportReply(): Promise<SupportReply> {
    return { reply: "", intent: "unknown", confidence: 0, needs_human: true, cited_doc_ids: [] };
  }
}
