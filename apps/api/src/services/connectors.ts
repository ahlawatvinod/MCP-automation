/**
 * Connector framework: one registry entry per external system. An entry describes how the
 * system is authorised, what it needs, which webhooks it sends and where its official
 * documentation lives. Only entries with `implemented: true` have code behind them (a probe,
 * a gateway and API routes); every other entry is shown as "pending" and can never report a
 * connection, so the dashboard cannot suggest that an unsupported API works.
 *
 * To add a connector: implement its gateway and probe (see services/integrations.ts), add its
 * provider to the integrations/credentials CHECK constraints in a migration, then flip
 * `implemented` and list its probe in `verification`.
 */

export type ConnectorCategory = "messaging" | "social" | "advertising" | "ai" | "email" | "productivity" | "analytics" | "payments" | "maps" | "crm" | "web";
export type AuthKind = "system_user_token" | "oauth2" | "api_key" | "bot_token" | "smtp" | "hmac_webhook" | "basic";

export interface ConnectorDef {
  key: string;
  name: string;
  category: ConnectorCategory;
  auth: AuthKind;
  implemented: boolean;
  /** Integration key used by workflows and the integrations table (implemented only). */
  integration?: "whatsapp" | "meta_graph" | "meta_marketing" | "anthropic" | "custom_webhook" | "website_api" | "smtp" | "hostinger_email" | "telegram" | "gmail" | "google_calendar" | "google_drive" | "google_sheets" | "google_analytics" | "linkedin" | "razorpay" | "stripe" | "sms";
  /** Permissions/scopes the platform needs, as the provider names them. */
  scopes: string[];
  /** The provider can push events to us. */
  webhooks: boolean;
  /** The provider offers a test/sandbox mode we use before live. */
  sandbox: string;
  /** Official documentation (the source of truth for capabilities). */
  docs: string;
  /** What the owner must provide to connect. */
  needs: string[];
  /** Capabilities that are built and tested (implemented connectors only). */
  capabilities: string[];
}

type GoogleRow = [key: "gmail" | "google_calendar" | "google_drive" | "google_sheets" | "google_analytics", name: string, category: ConnectorCategory, docs: string, scopes: string[], sandbox: string, needs: string[], capabilities: string[]];
/** Google connectors share one OAuth app; each connects its own grant with only its own scope. */
function google(rows: GoogleRow[]): ConnectorDef[] {
  return rows.map(([key, name, category, docs, scopes, sandbox, needs, capabilities]) => ({ key, name, category, auth: "oauth2", implemented: true, integration: key, scopes: ["openid", "email", ...scopes], webhooks: false, sandbox, docs, needs, capabilities }));
}

export const CONNECTORS: ConnectorDef[] = [
  {
    key: "whatsapp",
    name: "WhatsApp Business (Cloud API)",
    category: "messaging",
    auth: "system_user_token",
    implemented: true,
    integration: "whatsapp",
    scopes: ["whatsapp_business_messaging", "whatsapp_business_management"],
    webhooks: true,
    sandbox: "Meta test number and registered test recipients; platform transport dry_run",
    docs: "https://developers.facebook.com/docs/whatsapp/cloud-api",
    needs: ["WhatsApp Business Account id", "Phone number id", "System user access token", "App secret (webhook signatures)", "Webhook verify token"],
    capabilities: ["Text and template messages", "Image, video and document messages", "Inbound messages and statuses (signed webhooks)", "Template sync, draft and submit (approval)", "Consent, opt-out and 24-hour window enforcement", "Retry with backoff", "Human handover"],
  },
  {
    key: "meta_graph",
    name: "Facebook Pages and Instagram",
    category: "social",
    auth: "system_user_token",
    implemented: true,
    integration: "meta_graph",
    scopes: ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "pages_read_user_content", "pages_manage_engagement", "instagram_basic", "instagram_content_publish", "instagram_manage_comments", "leads_retrieval", "business_management"],
    webhooks: true,
    sandbox: "Test Page; every publish needs approval",
    docs: "https://developers.facebook.com/docs/graph-api",
    needs: ["Page id(s)", "Instagram professional account id(s)", "System user token with the scopes above"],
    capabilities: ["Read-only sync of Pages, Instagram and insights", "Scheduled posts (publish needs approval)", "Comment webhooks and replies", "Lead form intake (Lead Ads webhooks)", "Permission and token checks"],
  },
  {
    key: "meta_marketing",
    name: "Meta Marketing API (Ads)",
    category: "advertising",
    auth: "system_user_token",
    implemented: true,
    integration: "meta_marketing",
    scopes: ["ads_read", "ads_management", "business_management"],
    webhooks: false,
    sandbox: "Campaigns are created PAUSED; budget 0 by default; activation needs two approvals",
    docs: "https://developers.facebook.com/docs/marketing-apis",
    needs: ["Ad account id (act_…)", "System user token with ads scopes", "Spend caps decided by the owner"],
    capabilities: ["Read-only ad account sync and daily insights", "Campaign drafts (created PAUSED, approval)", "Budget change requests (approval; cap needs superadmin)", "Activation requests (two approvals)", "Pause"],
  },
  {
    key: "anthropic",
    name: "Claude (Anthropic API)",
    category: "ai",
    auth: "api_key",
    implemented: true,
    integration: "anthropic",
    scopes: [],
    webhooks: false,
    sandbox: "Per-brand monthly budget; 0 disables AI",
    docs: "https://docs.claude.com/en/api/overview",
    needs: ["Anthropic API key (brand or platform)", "Monthly AI budget"],
    capabilities: ["Structured support replies with knowledge base", "Usage and budget tracking"],
  },
  {
    key: "custom_webhook",
    name: "Custom webhook (outbound/inbound, HMAC-signed)",
    category: "web",
    auth: "hmac_webhook",
    implemented: true,
    integration: "custom_webhook",
    scopes: [],
    webhooks: true,
    sandbox: "Test = one signed ping to your URL; deliveries are dry_run while transport is dry_run; daily limit",
    docs: "/docs/INTEGRATION-SETUP.md#custom-webhooks",
    needs: ["HTTPS endpoint URL (outbound)", "Signing secret, 16+ characters (credential label default)", "Inbound secret (credential label inbound) to accept signed deliveries"],
    capabilities: ["Signed outbound deliveries (X-Mikxx-Signature, timestamp, delivery id)", "Signed inbound deliveries start workflows (webhook.received)", "Replay protection and 5-minute timestamp window", "Delivery log", "Private and loopback addresses refused"],
  },
  {
    key: "website_api",
    name: "Website API (Mikxx-managed sites)",
    category: "web",
    auth: "api_key",
    implemented: true,
    integration: "website_api",
    scopes: [],
    webhooks: false,
    sandbox: "Test = GET on the health path; every changing request needs approval and an allowed path",
    docs: "/docs/INTEGRATION-SETUP.md#website-api",
    needs: ["Site base URL (https)", "API key (sent as Bearer or X-API-Key)", "Health path", "Allowed paths for changing requests"],
    capabilities: ["Health check", "POST/PUT/PATCH/DELETE to allowed paths (approval)", "Delivery log"],
  },
  {
    key: "smtp",
    name: "SMTP email",
    category: "email",
    auth: "smtp",
    implemented: true,
    integration: "smtp",
    scopes: [],
    webhooks: false,
    sandbox: "Test = connect, TLS and login (sends nothing); sandbox sends only to test recipients; each email needs approval",
    docs: "https://datatracker.ietf.org/doc/html/rfc5321",
    needs: ["SMTP host and port (465 TLS or 587 STARTTLS)", "Username and password", "Sender address", "Test recipients"],
    capabilities: ["Login check without sending", "Plain-text email (approval; sandbox: test recipients only)", "Delivery log"],
  },
  {
    key: "hostinger_email",
    name: "Hostinger Email (SMTP)",
    category: "email",
    auth: "smtp",
    implemented: true,
    integration: "hostinger_email",
    scopes: [],
    webhooks: false,
    sandbox: "Preset smtp.hostinger.com:465 (TLS); test = login only; sandbox sends only to test recipients",
    docs: "https://support.hostinger.com/en/collections/1742665-email",
    needs: ["Mailbox address (username)", "Mailbox password", "Sender address", "Test recipients"],
    capabilities: ["Login check without sending", "Plain-text email (approval; sandbox: test recipients only)", "Delivery log"],
  },
  {
    key: "telegram",
    name: "Telegram Bot API",
    category: "messaging",
    auth: "bot_token",
    implemented: true,
    integration: "telegram",
    scopes: [],
    webhooks: true,
    sandbox: "Test = getMe; sandbox sends only to test chats; each message needs approval",
    docs: "https://core.telegram.org/bots/api",
    needs: ["Bot token from @BotFather", "Test chat ids (send /start to the bot first)"],
    capabilities: ["Token check (getMe)", "Text messages (approval; sandbox: test chats only)", "Inbound updates via webhook with secret token (setWebhook needs approval)", "telegram.received workflow trigger", "Delivery log"],
  },
  ...google([
    ["gmail", "Gmail", "email", "https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send", ["https://www.googleapis.com/auth/gmail.send"], "Test = token refresh with gmail.send granted (that scope cannot read the mailbox); sandbox sends only to test recipients; each email needs approval", ["Google OAuth app (Setup)", "Connect the Google account", "Test recipients"], ["Send plain-text email from the connected account (approval; sandbox: test recipients only)", "Delivery log"]],
    ["google_calendar", "Google Calendar", "productivity", "https://developers.google.com/workspace/calendar/api/v3/reference/events/insert", ["https://www.googleapis.com/auth/calendar.events"], "Test = events.list on the calendar; events are created with sendUpdates=none; sandbox: test attendees only", ["Google OAuth app (Setup)", "Connect the Google account", "Calendar ID (default primary)"], ["Create events without invitation emails (approval)", "Delivery log with event links"]],
    ["google_drive", "Google Drive", "productivity", "https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create", ["https://www.googleapis.com/auth/drive.file"], "Test = files.list; drive.file reaches only files Mikxx creates", ["Google OAuth app (Setup)", "Connect the Google account"], ["Create text/CSV/JSON files (workflows; daily limit)", "Delivery log with file links"]],
    ["google_sheets", "Google Sheets", "productivity", "https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append", ["https://www.googleapis.com/auth/spreadsheets"], "Test = spreadsheets.get on the configured sheet and tab", ["Google OAuth app (Setup)", "Connect the Google account", "Spreadsheet ID and tab name"], ["Append rows (workflows; daily limit)", "Delivery log"]],
    ["google_analytics", "Google Analytics 4", "analytics", "https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport", ["https://www.googleapis.com/auth/analytics.readonly"], "Test = getMetadata on the property (read-only)", ["Google OAuth app (Setup)", "Connect the Google account", "GA4 property ID"], ["Run reports (metrics and dimensions, read-only)"]],
  ]),
  {
    key: "linkedin",
    name: "LinkedIn (member posts)",
    category: "social",
    auth: "oauth2",
    implemented: true,
    integration: "linkedin",
    scopes: ["openid", "profile", "email", "w_member_social"],
    webhooks: false,
    sandbox: "Test = userinfo; no sandbox for posts: they need live activation (two-person approval) and one approval each",
    docs: "https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api",
    needs: ["LinkedIn app with Sign In with LinkedIn (OpenID Connect) and Share on LinkedIn (Setup)", "Connect the member account (tokens last 60 days)"],
    capabilities: ["Text posts on the connected member's profile (approval; live only)", "Delivery log"],
  },
  {
    key: "razorpay",
    name: "Razorpay",
    category: "payments",
    auth: "basic",
    implemented: true,
    integration: "razorpay",
    scopes: [],
    webhooks: true,
    sandbox: "Test = payments.list; sandbox uses rzp_test_ keys only; links are created with Razorpay notifications off",
    docs: "https://razorpay.com/docs/api/payments/payment-links/create-standard/",
    needs: ["Key ID (config) and key secret (credential)", "Webhook secret (credential label webhook) for payment events"],
    capabilities: ["Payment links (approval; amount limit)", "Signed webhooks (X-Razorpay-Signature) → payment.event", "Delivery log with link URLs"],
  },
  {
    key: "stripe",
    name: "Stripe",
    category: "payments",
    auth: "api_key",
    implemented: true,
    integration: "stripe",
    scopes: [],
    webhooks: true,
    sandbox: "Test = payment_links.list; sandbox uses sk_test_/rk_test_ keys only",
    docs: "https://docs.stripe.com/api/payment-link/create",
    needs: ["Secret or restricted key (prices and payment links write)", "Webhook signing secret (credential label webhook) for payment events"],
    capabilities: ["Payment links via a one-off price (approval; amount limit; idempotent)", "Signed webhooks (Stripe-Signature) → payment.event", "Delivery log with link URLs"],
  },
  {
    key: "sms",
    name: "SMS (Twilio)",
    category: "messaging",
    auth: "basic",
    implemented: true,
    integration: "sms",
    scopes: [],
    webhooks: false,
    sandbox: "Test = account fetch (must be active); sandbox sends only to test numbers; each SMS needs approval",
    docs: "https://www.twilio.com/docs/messaging/api/message-resource",
    needs: ["Account SID and sender number or messaging service (config)", "Auth token (credential)", "Test numbers (E.164)"],
    capabilities: ["Text SMS (approval; sandbox: test numbers only)", "Delivery log"],
  },
  ...(
    [
      ["youtube", "YouTube Data API", "social", "oauth2", "https://developers.google.com/youtube/v3", ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"], true, "Uploads from unverified API projects are locked private until Google audits the project"],
      ["google_ads", "Google Ads", "advertising", "oauth2", "https://developers.google.com/google-ads/api/docs/start", ["https://www.googleapis.com/auth/adwords"], false, "Needs a Google Ads developer token (approval by Google) and a manager account"],
      ["google_maps", "Google Maps Platform", "maps", "api_key", "https://developers.google.com/maps/documentation", [], false, "Billed per call; needs a billing account and a decision on which APIs to enable"],
      ["crm_api", "External CRM API", "crm", "oauth2", "", [], true, "The owner has to choose which CRM"],
    ] as const
  ).map(([key, name, category, auth, docs, scopes, webhooks, why]) => ({
    key,
    name,
    category: category as ConnectorCategory,
    auth: auth as AuthKind,
    implemented: false,
    scopes: [...scopes],
    webhooks,
    sandbox: "—",
    docs,
    needs: [why],
    capabilities: [],
  })),
];

/**
 * Status shown in the Integration Center. Every value comes from recorded facts:
 * - pending: not implemented yet, or a credential is stored but has never been tested;
 * - not_configured: implemented, no credential;
 * - expired: the provider reported an expiry time in the past (token check during sync);
 * - error: the last real test call failed;
 * - disabled: a test passed but the brand switched the integration off;
 * - connected: a real authenticated call passed (sandbox);
 * - verified: a real authenticated call passed while live.
 */
export type CenterStatus = "not_configured" | "pending" | "connected" | "verified" | "expired" | "error" | "disabled";

export function centerStatus(f: {
  implemented: boolean;
  credentials: number;
  status: string | null;
  activation_state: string | null;
  token_expires_at: string | null;
  now: Date;
}): CenterStatus {
  if (!f.implemented) return "pending";
  if (f.token_expires_at && new Date(f.token_expires_at).getTime() <= f.now.getTime()) return "expired";
  const status = f.status ?? "not_configured";
  if (status === "failing") return "error";
  if (f.credentials === 0 && status === "not_configured") return "not_configured";
  if (status === "configured" || status === "not_configured") return "pending";
  if (f.activation_state === "disabled") return "disabled";
  return status === "live_verified" ? "verified" : "connected";
}
