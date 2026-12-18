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
  integration?: "whatsapp" | "meta_graph" | "meta_marketing" | "anthropic" | "custom_webhook" | "website_api" | "smtp" | "hostinger_email" | "telegram";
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
  ...(
    [
      ["gmail", "Gmail", "email", "oauth2", "https://developers.google.com/gmail/api", ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"], true],
      ["google_calendar", "Google Calendar", "productivity", "oauth2", "https://developers.google.com/calendar/api", ["https://www.googleapis.com/auth/calendar.events"], true],
      ["google_drive", "Google Drive", "productivity", "oauth2", "https://developers.google.com/drive/api", ["https://www.googleapis.com/auth/drive.file"], true],
      ["google_sheets", "Google Sheets", "productivity", "oauth2", "https://developers.google.com/sheets/api", ["https://www.googleapis.com/auth/spreadsheets"], false],
      ["linkedin", "LinkedIn", "social", "oauth2", "https://learn.microsoft.com/en-us/linkedin/", ["w_member_social", "r_organization_social", "w_organization_social"], true],
      ["youtube", "YouTube Data API", "social", "oauth2", "https://developers.google.com/youtube/v3", ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"], true],
      ["google_ads", "Google Ads", "advertising", "oauth2", "https://developers.google.com/google-ads/api/docs/start", ["https://www.googleapis.com/auth/adwords"], false],
      ["google_analytics", "Google Analytics 4", "analytics", "oauth2", "https://developers.google.com/analytics/devguides/reporting/data/v1", ["https://www.googleapis.com/auth/analytics.readonly"], false],
      ["razorpay", "Razorpay", "payments", "basic", "https://razorpay.com/docs/api/", [], true],
      ["stripe", "Stripe", "payments", "api_key", "https://docs.stripe.com/api", [], true],
      ["google_maps", "Google Maps Platform", "maps", "api_key", "https://developers.google.com/maps/documentation", [], false],
      ["sms", "SMS provider (e.g. MSG91, Twilio)", "messaging", "api_key", "https://www.twilio.com/docs/messaging/api", [], true],
      ["crm_api", "External CRM API", "crm", "oauth2", "", [], true],
    ] as const
  ).map(([key, name, category, auth, docs, scopes, webhooks]) => ({
    key,
    name,
    category: category as ConnectorCategory,
    auth: auth as AuthKind,
    implemented: false,
    scopes: [...scopes],
    webhooks,
    sandbox: "—",
    docs,
    needs: ["Implementation and a verified test before it can be connected"],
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
