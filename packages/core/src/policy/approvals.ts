/**
 * Which actions need a human decision, how risky they are, and how many approvers they need.
 * Every action an AI, MCP client or workflow can trigger that spends money, reaches many
 * people, publishes publicly or changes administration is listed here. Unlisted actions
 * that look sensitive default to requiring approval (fail closed).
 */
export type ApprovalCategory =
  | "ad_spend"
  | "bulk_campaign"
  | "publish"
  | "sensitive_action"
  | "admin_change"
  | "integration_activation"
  | "template_submission";
export type Risk = "low" | "medium" | "high" | "critical";

export interface ActionRule {
  category: ApprovalCategory;
  risk: Risk;
  /** Distinct human approvers needed. Requester never counts. */
  approvals: 1 | 2;
  /** Hours before the request expires unanswered. */
  ttlHours: number;
  /** Superadmin must be one of the approvers. */
  superadminRequired?: boolean;
  description: string;
}

export const ACTION_RULES: Record<string, ActionRule> = {
  "campaign.launch": { category: "bulk_campaign", risk: "high", approvals: 1, ttlHours: 72, description: "Send a WhatsApp marketing campaign to an audience" },
  "campaign.launch_large": { category: "bulk_campaign", risk: "critical", approvals: 2, ttlHours: 72, description: "Campaign to more than 5,000 recipients" },
  "social.publish": { category: "publish", risk: "medium", approvals: 1, ttlHours: 168, description: "Publish a Facebook or Instagram post" },
  "ads.create_campaign": { category: "ad_spend", risk: "high", approvals: 1, ttlHours: 72, description: "Create an ad campaign (created PAUSED on Meta)" },
  "ads.activate": { category: "ad_spend", risk: "critical", approvals: 2, ttlHours: 48, description: "Start spending: set an ad campaign ACTIVE" },
  "ads.set_budget": { category: "ad_spend", risk: "high", approvals: 1, ttlHours: 48, description: "Change an ad budget" },
  "ads.set_budget_over_cap": { category: "ad_spend", risk: "critical", approvals: 2, ttlHours: 48, superadminRequired: true, description: "Budget above the brand cap" },
  "template.submit": { category: "template_submission", risk: "medium", approvals: 1, ttlHours: 168, description: "Submit a WhatsApp template to Meta for review" },
  "contacts.bulk_import": { category: "sensitive_action", risk: "medium", approvals: 1, ttlHours: 72, description: "Import contacts in bulk" },
  "contacts.export": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 24, description: "Export personal data" },
  "contacts.delete": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 72, description: "Erase a contact (data subject request)" },
  "consent.override": { category: "sensitive_action", risk: "critical", approvals: 2, ttlHours: 24, description: "Manually change consent without customer evidence" },
  "integration.activate_live": { category: "integration_activation", risk: "critical", approvals: 2, ttlHours: 72, superadminRequired: true, description: "Switch an integration from sandbox to live" },
  "platform.live_mode": { category: "admin_change", risk: "critical", approvals: 2, ttlHours: 24, superadminRequired: true, description: "Turn on platform live mode" },
  "brand.member_role": { category: "admin_change", risk: "medium", approvals: 1, ttlHours: 72, description: "Grant or change a brand role" },
  "budget.set_caps": { category: "admin_change", risk: "high", approvals: 1, ttlHours: 48, superadminRequired: true, description: "Change a brand's ad spend caps" },
  "custom_workflow.enable": { category: "admin_change", risk: "high", approvals: 1, ttlHours: 72, description: "Enable one exact version of a custom workflow (created in the dashboard or through MCP)" },
  "workflow.step_approval": { category: "sensitive_action", risk: "medium", approvals: 1, ttlHours: 72, description: "A running custom workflow asks a person to approve its next steps" },
  "workflow.enable": { category: "admin_change", risk: "medium", approvals: 1, ttlHours: 72, description: "Enable an automation workflow for a brand" },
  "api_key.create": { category: "admin_change", risk: "high", approvals: 1, ttlHours: 24, description: "Issue a machine API key" },
  "channel.connect": { category: "admin_change", risk: "medium", approvals: 1, ttlHours: 72, description: "Connect an additional Meta account of a kind the brand already has" },
  "consent_policy.update": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 72, description: "Change a brand's approved consent policy" },
  "superadmin.grant": { category: "admin_change", risk: "critical", approvals: 1, ttlHours: 24, superadminRequired: true, description: "Make an account a platform superadmin" },
  "meta.subscribe_webhooks": { category: "integration_activation", risk: "medium", approvals: 1, ttlHours: 72, description: "Subscribe a Page to Meta webhook fields (comments, leads)" },
  "whatsapp.test_send": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 24, description: "Send one WhatsApp test message to a registered test recipient" },
  "email.send": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 24, description: "Send one email through the brand's SMTP connector (sandbox: test recipients only)" },
  "telegram.send": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 24, description: "Send one Telegram message from the brand's bot (sandbox: test chats only)" },
  "website.request": { category: "publish", risk: "high", approvals: 1, ttlHours: 72, description: "Make one changing request (POST/PUT/PATCH/DELETE) to the brand's website API" },
  "sms.send": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 24, description: "Send one SMS through the brand's Twilio account (sandbox: test recipients only)" },
  "calendar.create_event": { category: "sensitive_action", risk: "medium", approvals: 1, ttlHours: 72, description: "Create one Google Calendar event (no invitation emails; sandbox: test attendees only)" },
  "linkedin.publish": { category: "publish", risk: "high", approvals: 1, ttlHours: 168, description: "Publish one post on the connected LinkedIn member profile (live activation only)" },
  "payment_link.create": { category: "sensitive_action", risk: "high", approvals: 1, ttlHours: 72, description: "Create one Razorpay or Stripe payment link (sandbox: test keys only; the provider notifies no one)" },
  "telegram.set_webhook": { category: "integration_activation", risk: "medium", approvals: 1, ttlHours: 72, description: "Point the brand's Telegram bot updates at Mikxx (setWebhook)" },
  "ai.settings_update": { category: "admin_change", risk: "medium", approvals: 1, ttlHours: 72, description: "Raise a brand's AI spend: pricier model, higher effort or budget, re-enable AI" },
};

export function ruleFor(action: string): ActionRule {
  return (
    ACTION_RULES[action] ?? {
      category: "sensitive_action",
      risk: "high",
      approvals: 1,
      ttlHours: 24,
      description: `Unclassified action ${action} (fail-closed default)`,
    }
  );
}

/** Large campaigns escalate to the two-person rule. */
export function campaignAction(audienceCount: number): "campaign.launch" | "campaign.launch_large" {
  return audienceCount > 5000 ? "campaign.launch_large" : "campaign.launch";
}

export interface DecisionCheck {
  requesterKind: string;
  requesterId: string;
  deciderId: string;
  deciderIsSuperadmin: boolean;
  deciderCanApprove: boolean;
  priorApproverIds: readonly string[];
  status: string;
  expiresAt: Date;
  now: Date;
}

export type DecisionVerdict = { ok: true } | { ok: false; reason: string };

/** Separation of duties: no self-approval, no double votes, only pending and unexpired. */
export function checkDecision(c: DecisionCheck): DecisionVerdict {
  if (c.status !== "pending") return { ok: false, reason: `Request is ${c.status}` };
  if (c.expiresAt.getTime() <= c.now.getTime()) return { ok: false, reason: "Request expired" };
  if (!c.deciderCanApprove && !c.deciderIsSuperadmin) return { ok: false, reason: "Not an approver for this brand" };
  // OAuth requests through Claude are recorded as kind "mcp" with the person's user id: the same person cannot approve them either.
  if ((c.requesterKind === "user" || c.requesterKind === "mcp") && c.requesterId === c.deciderId) return { ok: false, reason: "Requester cannot approve their own request" };
  if (c.priorApproverIds.includes(c.deciderId)) return { ok: false, reason: "Already decided by this user" };
  return { ok: true };
}

/** After an approve vote: is the request now fully approved? */
export function isFullyApproved(rule: ActionRule, approverIds: readonly string[], superadminApproved: boolean): boolean {
  const distinct = new Set(approverIds).size;
  if (distinct < rule.approvals) return false;
  if (rule.superadminRequired && !superadminApproved) return false;
  return true;
}
