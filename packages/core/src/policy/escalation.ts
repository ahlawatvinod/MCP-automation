/**
 * When the AI must hand a conversation to a human. Checked both before calling Claude
 * (hard triggers on the customer's text) and after (the model's own assessment).
 */
export type EscalationReason =
  | "customer_requested_human"
  | "complaint_or_legal"
  | "payment_or_refund"
  | "safety_or_harm"
  | "low_confidence"
  | "model_flagged"
  | "repeated_failure"
  | "ai_unavailable"
  | "ai_budget_exceeded"
  | "policy_blocked";

const RULES: { reason: EscalationReason; priority: "normal" | "high" | "urgent"; pattern: RegExp }[] = [
  { reason: "safety_or_harm", priority: "urgent", pattern: /\b(suicide|kill myself|self[- ]harm|threat|bomb|abuse|harass)/iu },
  { reason: "complaint_or_legal", priority: "high", pattern: /\b(lawyer|legal action|court|consumer forum|police|fraud|scam|cheat(ed)?|complaint)\b/iu },
  { reason: "payment_or_refund", priority: "high", pattern: /\b(refund|chargeback|money back|double charged|payment failed|paisa wapas)\b/iu },
  { reason: "customer_requested_human", priority: "normal", pattern: /\b(human|real person|agent|representative|talk to (someone|a person)|call me|manager)\b/iu },
];

export interface PreCheck {
  escalate: boolean;
  reason?: EscalationReason;
  priority?: "normal" | "high" | "urgent";
}

export function preCheckInbound(text: string): PreCheck {
  for (const r of RULES) if (r.pattern.test(text)) return { escalate: true, reason: r.reason, priority: r.priority };
  return { escalate: false };
}

export interface ModelAssessment {
  confidence: number; // 0..1
  needs_human: boolean;
  intent: string;
}

export function postCheckModel(a: ModelAssessment, minConfidence = 0.6, recentAiFailures = 0): PreCheck {
  if (a.needs_human) return { escalate: true, reason: "model_flagged", priority: "normal" };
  if (a.confidence < minConfidence) return { escalate: true, reason: "low_confidence", priority: "normal" };
  if (recentAiFailures >= 2) return { escalate: true, reason: "repeated_failure", priority: "normal" };
  return { escalate: false };
}
