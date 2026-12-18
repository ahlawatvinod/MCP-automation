import type { Tx } from "../db.ts";

/**
 * Domain events that start workflows on the built-in engine (names: workflows/catalog/dsl.ts
 * EVENT_NAMES). Written to the engine_events outbox inside the caller's transaction, so an
 * event exists exactly when the change that caused it committed. The worker drains the
 * outbox and starts the brand's enabled workflows that subscribe to the event.
 * Payloads carry ids and small facts, never message bodies or secrets.
 */
export type EngineEventName =
  | "message.inbound"
  | "message.failed"
  | "lead.created"
  | "lead.scored"
  | "leadgen.received"
  | "comment.received"
  | "approval.decided"
  | "conversation.escalated"
  | "escalation.resolved"
  | "template.status_changed"
  | "campaign.completed"
  | "campaign.replied"
  | "social.published"
  | "social.publish_failed"
  | "ad.spend_updated"
  | "integration.test_failed"
  | "contact.stage_changed"
  | "deploy.completed"
  | "webhook.received"
  | "telegram.received"
  | "payment.event";

export async function emitEvent(tx: Tx, brandId: string, name: EngineEventName, payload: Record<string, unknown>): Promise<void> {
  await tx.query("INSERT INTO engine_events (brand_id, name, payload) VALUES ($1,$2,$3)", [brandId, name, payload]);
}

/**
 * Keys each emitter puts in the payload (kept next to the emitters; a unit test checks that
 * every subscribing workflow's required inputs are among them). Events with no emitter in
 * the API are started by an external system through the run endpoint instead.
 */
export const EVENT_PAYLOAD_KEYS: Record<EngineEventName, readonly string[] | null> = {
  "message.inbound": ["conversation_id", "contactId", "message_id", "text", "handled_by", "consent_recorded", "referral"],
  "message.failed": ["message_id", "errors"],
  "lead.created": ["lead_id", "contactId", "source", "consent_marketing"],
  "lead.scored": ["lead_id", "contactId", "score", "status"],
  "leadgen.received": ["lead_id", "leadgen_id", "form_id", "page_id", "ad_id", "fields"],
  "comment.received": ["comment_id", "external_comment_id", "post_id", "platform", "channel_id", "parent_comment_id", "text"], // services/comments.ts
  "approval.decided": ["approval_id", "action", "status"],
  "conversation.escalated": ["conversation_id", "escalation_id", "reason", "priority"],
  "escalation.resolved": ["escalation_id", "conversation_id", "contactId"],
  "template.status_changed": ["template_id", "status", "previous", "reason"],
  "campaign.completed": ["campaign_id", "stats"],
  "campaign.replied": ["contactId", "campaign_id", "conversation_id"],
  "social.published": ["post_id", "channel", "external_post_id"],
  "social.publish_failed": ["post_id", "error"],
  "ad.spend_updated": ["day", "since", "until", "currency", "spent_day_minor", "month_spent_minor", "daily_cap_minor", "monthly_cap_minor", "daily_cap_exceeded", "monthly_cap_exceeded", "other_currency_rows", "escalation_ids"], // services/meta-sync.ts
  "integration.test_failed": ["provider", "error", "missing_scopes"],
  "contact.stage_changed": ["contactId", "crm_stage", "previous"],
  "deploy.completed": null, // sent by the deploy pipeline through the run endpoint
  "webhook.received": ["delivery_id", "event", "data"], // routes/direct-connectors.ts (signed inbound custom webhook)
  "telegram.received": ["delivery_id", "update_id", "chat_id", "from_username", "text"], // routes/direct-connectors.ts
  "payment.event": ["delivery_id", "provider", "type", "object_id", "amount", "currency", "status"], // routes/direct-connectors.ts (signed Razorpay/Stripe webhooks)
};
