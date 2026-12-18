import { z } from "zod";

/** All runtime configuration comes from the environment. See .env.example. */
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default("0.0.0.0"),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:8080"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_TTL: z.string().default("1h"),
  MIKXX_MASTER_KEY: z.string().min(1),
  CORS_ORIGINS: z.string().default("http://localhost:5173"),

  // Meta platform app (one app serves all brands; each brand brings its own assets and tokens).
  META_GRAPH_BASE_URL: z.string().url().default("https://graph.facebook.com"),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default("v24.0"),
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),

  // Claude
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  AI_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),

  // Claude connector (OAuth). The API's PUBLIC_BASE_URL is the OAuth issuer; MCP_PUBLIC_URL is the
  // MCP endpoint tokens are bound to (RFC 8707 resource). DASHBOARD_URL hosts the consent page
  // (defaults to PUBLIC_BASE_URL). OAUTH_EXTRA_REDIRECT_URIS: comma list of exact redirect URIs
  // allowed in dynamic client registration besides claude.ai's callback and loopback URIs.
  MCP_PUBLIC_URL: z.string().url().default("http://localhost:8790/mcp"),
  DASHBOARD_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  OAUTH_EXTRA_REDIRECT_URIS: z.string().default(""),

  // OAuth apps for connectors (Google, LinkedIn). The setup wizard's vault values win; these are
  // fallbacks. Redirect URI to register with both: <PUBLIC_BASE_URL>/oauth/connectors/callback
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  // LinkedIn versioned REST API (YYYYMM). Versions are retired after about a year: check
  // https://learn.microsoft.com/en-us/linkedin/marketing/versioning before going live.
  LINKEDIN_API_VERSION: z.string().regex(/^\d{6}$/).default("202611"),

  // Delivery: when false, the dispatcher never calls Meta and records messages as dry_run.
  OUTBOUND_TRANSPORT: z.enum(["meta", "dry_run"]).default("dry_run"),

  // AI (phase 18): default monthly AI budget per brand in USD until a brand sets its own
  // (0 = humans handle everything), and the per-attempt Claude timeout.
  AI_DEFAULT_MONTHLY_BUDGET_USD: z.coerce.number().min(0).max(100000).default(25),
  AI_TIMEOUT_MS: z.coerce.number().int().min(5000).max(600000).default(60000),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
