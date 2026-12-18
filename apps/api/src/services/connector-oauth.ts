import { createHash, randomBytes } from "node:crypto";
import { audit, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { policyDenied } from "../errors.ts";
import { storeCredential } from "./credentials.ts";
import { readPlatformSecret } from "./platform-secrets.ts";

/**
 * OAuth 2.0 authorization-code connections for connectors (Google services, LinkedIn).
 *
 * One grant per connector and brand, with only that connector's scopes (Gmail never gets
 * Drive access). The platform owns one OAuth app per provider family (setup wizard, or env
 * fallback); a brand admin clicks Connect, signs in at Google/LinkedIn, and the callback
 * stores the refresh token (Google) or access token (LinkedIn) encrypted as the connector's
 * credential. The browser only ever carries the random `state`; the PKCE verifier stays in
 * connector_oauth_states, and a state is used once and expires after 10 minutes.
 * A connection makes the connector "configured", never "connected": a real test call is still
 * required.
 */

export const OAUTH_PROVIDERS = ["gmail", "google_calendar", "google_drive", "google_sheets", "google_analytics", "linkedin"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];
export function isOAuth(p: string): p is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(p);
}
export type OAuthFamily = "google" | "linkedin";
export const familyOf = (p: OAuthProvider): OAuthFamily => (p === "linkedin" ? "linkedin" : "google");

/** Scopes each connector needs (Google's and LinkedIn's names). Identity scopes are added at sign-in. */
export const OAUTH_SCOPES: Record<OAuthProvider, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.send"],
  google_calendar: ["https://www.googleapis.com/auth/calendar.events"],
  google_drive: ["https://www.googleapis.com/auth/drive.file"],
  google_sheets: ["https://www.googleapis.com/auth/spreadsheets"],
  google_analytics: ["https://www.googleapis.com/auth/analytics.readonly"],
  linkedin: ["w_member_social"],
};
const IDENTITY: Record<OAuthFamily, string[]> = { google: ["openid", "email"], linkedin: ["openid", "profile", "email"] };

const ENDPOINTS = {
  google: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
  linkedin: { authorize: "https://www.linkedin.com/oauth/v2/authorization", token: "https://www.linkedin.com/oauth/v2/accessToken", userinfo: "https://api.linkedin.com/v2/userinfo" },
} as const;

export class OAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(message);
    this.name = "OAuthError";
  }
}

export function redirectUri(deps: Deps): string {
  return `${deps.config.PUBLIC_BASE_URL.replace(/\/$/, "")}/oauth/connectors/callback`;
}

export async function oauthApp(deps: Deps, family: OAuthFamily): Promise<{ clientId: string; clientSecret: string; source: "vault" | "env" } | null> {
  const env = family === "google" ? { id: deps.config.GOOGLE_OAUTH_CLIENT_ID, secret: deps.config.GOOGLE_OAUTH_CLIENT_SECRET } : { id: deps.config.LINKEDIN_CLIENT_ID, secret: deps.config.LINKEDIN_CLIENT_SECRET };
  const vault = await deps.db.platform(async (tx) => {
    const id = await oauthClientId(tx, family);
    const secret = await readPlatformSecret(tx, deps, `${family}.oauth_client_secret`).catch(() => null);
    return { id, secret };
  });
  if (vault.id && vault.secret) return { clientId: vault.id, clientSecret: vault.secret, source: "vault" };
  if (env.id && env.secret) return { clientId: env.id, clientSecret: env.secret, source: "env" };
  return null;
}

const b64url = (b: Buffer) => b.toString("base64url");

export async function startOAuth(deps: Deps, brandId: string, provider: OAuthProvider, userId: string): Promise<{ url: string; expires_at: string }> {
  const family = familyOf(provider);
  const app = await oauthApp(deps, family);
  if (!app) throw policyDenied("oauth_app_missing", `The platform's ${family === "google" ? "Google" : "LinkedIn"} OAuth app is not set up (Setup → ${family === "google" ? "Google" : "LinkedIn"} OAuth app)`);
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const scopes = [...IDENTITY[family], ...OAUTH_SCOPES[provider]];
  const expires = new Date(deps.now().getTime() + 10 * 60_000);
  await deps.db.brand(brandId, async (tx) => {
    await tx.query("DELETE FROM connector_oauth_states WHERE expires_at < $1", [deps.now()]);
    await tx.query("INSERT INTO connector_oauth_states (id, brand_id, provider, user_id, code_verifier, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [state, brandId, provider, userId, verifier, scopes, expires]);
    await audit(tx, { brandId, actorKind: "user", actorId: userId, action: "connector.oauth_started", targetType: "integration", targetId: provider, metadata: { scopes } });
  });
  const q = new URLSearchParams({ response_type: "code", client_id: app.clientId, redirect_uri: redirectUri(deps), scope: scopes.join(" "), state });
  if (family === "google") {
    // Offline access + consent so Google returns a refresh token; PKCE on top of the client secret.
    q.set("access_type", "offline");
    q.set("prompt", "consent");
    q.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
    q.set("code_challenge_method", "S256");
  }
  return { url: `${ENDPOINTS[family].authorize}?${q.toString()}`, expires_at: expires.toISOString() };
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

async function tokenCall(deps: Deps, family: OAuthFamily, params: Record<string, string>): Promise<TokenResponse> {
  const app = await oauthApp(deps, family);
  if (!app) throw new OAuthError("oauth_app_missing", "OAuth app is not set up");
  const body = new URLSearchParams({ ...params, client_id: app.clientId, client_secret: app.clientSecret }).toString();
  const r = await deps.connectors.httpRequest("POST", ENDPOINTS[family].token, { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body);
  let j: TokenResponse = {};
  try {
    j = JSON.parse(r.body);
  } catch {
    /* not JSON */
  }
  if (r.status !== 200 || !j.access_token) throw new OAuthError(j.error ?? `http_${r.status}`, (j.error_description ?? j.error ?? `Token endpoint answered HTTP ${r.status}`).slice(0, 300), r.status);
  return j;
}

/** Payload of an ID token received directly from the token endpoint over TLS (OIDC §3.1.3.7 allows skipping the signature check). */
function idClaims(idToken?: string): Record<string, unknown> {
  try {
    return idToken ? JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) : {};
  } catch {
    return {};
  }
}

/** Stored as the connector's encrypted credential. */
export interface OAuthSecret {
  refresh_token?: string;
  access_token?: string;
  expires_at?: string;
}

/** The OAuth callback: exchanges the code, stores the token, records the account. Returns where to send the browser. */
export async function finishOAuth(deps: Deps, q: { state?: string; code?: string; error?: string }): Promise<{ provider: string | null; ok: boolean; error?: string }> {
  if (!q.state || q.state.length < 32) return { provider: null, ok: false, error: "invalid_state" };
  const row = await deps.db.platform((tx) =>
    one<{ brand_id: string; provider: OAuthProvider; user_id: string; code_verifier: string; scopes: string[]; expires_at: Date }>(tx, "DELETE FROM connector_oauth_states WHERE id = $1 RETURNING *", [q.state]),
  );
  if (!row) return { provider: null, ok: false, error: "invalid_state" };
  const fail = async (error: string, message?: string) => {
    await deps.db.brand(row.brand_id, (tx) => audit(tx, { brandId: row.brand_id, actorKind: "user", actorId: row.user_id, action: "connector.oauth_failed", targetType: "integration", targetId: row.provider, metadata: { error, message: message?.slice(0, 200) ?? null } }));
    return { provider: row.provider, ok: false, error };
  };
  if (new Date(row.expires_at).getTime() < deps.now().getTime()) return fail("state_expired");
  if (q.error) return fail(/^[a-z_]{1,40}$/.test(q.error) ? q.error : "denied");
  if (!q.code) return fail("no_code");
  const family = familyOf(row.provider);
  let t: TokenResponse;
  try {
    t = await tokenCall(deps, family, { grant_type: "authorization_code", code: q.code, redirect_uri: redirectUri(deps), ...(family === "google" ? { code_verifier: row.code_verifier } : {}) });
  } catch (e) {
    const err = e as OAuthError;
    return fail(/^[a-z_]{1,40}$/.test(String(err.code)) ? err.code : "token_error", err.message);
  }
  // Google answers the short "email"/"profile" scopes with their long names; store the short ones.
  const granted = (t.scope ?? "").split(/[ ,]+/).filter(Boolean).map((x) => x.replace(/^https:\/\/www\.googleapis\.com\/auth\/userinfo\.(email|profile)$/, "$1"));
  const claims = idClaims(t.id_token);
  const account: Record<string, unknown> = { account: typeof claims.email === "string" ? claims.email : null, account_id: typeof claims.sub === "string" ? claims.sub : null };
  let secret: OAuthSecret;
  if (family === "google") {
    if (!t.refresh_token) return fail("no_refresh_token", "Google returned no refresh token");
    secret = { refresh_token: t.refresh_token };
  } else {
    const expiresAt = new Date(deps.now().getTime() + (t.expires_in ?? 0) * 1000).toISOString();
    secret = { access_token: t.access_token!, expires_at: expiresAt, ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}) };
    account.token_expires_at = expiresAt;
    if (!account.account_id) {
      const u = await deps.connectors.httpRequest("GET", ENDPOINTS.linkedin.userinfo, { authorization: `Bearer ${t.access_token}` }).catch(() => null);
      try {
        const j = u && u.status === 200 ? JSON.parse(u.body) : {};
        account.account_id = j.sub ?? null;
        account.account = j.email ?? null;
        account.account_name = j.name ?? null;
      } catch {
        /* keep nulls */
      }
    } else account.account_name = typeof claims.name === "string" ? claims.name : null;
  }
  await deps.db.brand(row.brand_id, async (tx) => {
    await storeCredential(tx, deps, row.brand_id, { provider: row.provider, label: "default", secret: JSON.stringify(secret), environment: "live", actorId: row.user_id });
    const config = { ...account, granted_scopes: granted, connected_at: deps.now().toISOString(), connected_by: row.user_id };
    await tx.query(
      `INSERT INTO integrations (brand_id, provider, status, config) VALUES ($1,$2,'configured',$3)
       ON CONFLICT (brand_id, provider) DO UPDATE SET status = 'configured', config = integrations.config || EXCLUDED.config, updated_at = now()`,
      [row.brand_id, row.provider, config],
    );
    await audit(tx, { brandId: row.brand_id, actorKind: "user", actorId: row.user_id, action: "connector.oauth_connected", targetType: "integration", targetId: row.provider, metadata: { account: account.account ?? null, granted_scopes: granted } });
  });
  tokenCache.delete(`${row.brand_id}:${row.provider}`);
  return { provider: row.provider, ok: true };
}

// Access tokens --------------------------------------------------------------------------------
const tokenCache = new Map<string, { token: string; scopes: string[]; exp: number }>();

/** A usable access token for the connector (refreshed for Google; checked for expiry for LinkedIn). */
export async function accessToken(deps: Deps, brandId: string, provider: OAuthProvider, secretJson: string): Promise<{ token: string; scopes: string[] | null }> {
  let s: OAuthSecret;
  try {
    s = JSON.parse(secretJson);
  } catch {
    throw new OAuthError("bad_credential", "Stored credential is not an OAuth token; connect the account again");
  }
  const now = deps.now().getTime();
  if (familyOf(provider) === "linkedin") {
    if (!s.access_token) throw new OAuthError("bad_credential", "No access token stored; connect again");
    if (s.expires_at && new Date(s.expires_at).getTime() <= now) throw new OAuthError("token_expired", "The LinkedIn token has expired; connect the account again");
    return { token: s.access_token, scopes: null };
  }
  if (!s.refresh_token) throw new OAuthError("bad_credential", "No refresh token stored; connect again");
  const key = `${brandId}:${provider}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp - 60_000 > now) return { token: hit.token, scopes: hit.scopes };
  const t = await tokenCall(deps, "google", { grant_type: "refresh_token", refresh_token: s.refresh_token });
  const scopes = (t.scope ?? "").split(" ").filter(Boolean);
  tokenCache.set(key, { token: t.access_token!, scopes, exp: now + (t.expires_in ?? 3600) * 1000 });
  return { token: t.access_token!, scopes };
}

export function clearTokenCache(): void {
  tokenCache.clear();
}

/**
 * Checks the platform OAuth app's client id and secret with a deliberately invalid code:
 * a valid client gets `invalid_grant`/`invalid_request` back, a wrong one `invalid_client`.
 * Nothing is authorised by this call.
 */
export async function checkOAuthApp(deps: Deps, family: OAuthFamily): Promise<{ ok: boolean; detail: Record<string, unknown> }> {
  try {
    await tokenCall(deps, family, { grant_type: "authorization_code", code: "mikxx-client-check", redirect_uri: redirectUri(deps) });
    return { ok: false, detail: { error: "unexpected", message: "The token endpoint accepted an invalid code" } };
  } catch (e) {
    const err = e as OAuthError;
    if (err.code === "oauth_app_missing") return { ok: false, detail: { error: err.code, message: err.message } };
    const ok = err.code !== "invalid_client" && err.status !== 401 && !String(err.code).startsWith("http_5");
    return { ok, detail: { call: `${family}.token(invalid code)`, answer: err.code, ...(ok ? {} : { error: err.code, message: err.message }) } };
  }
}

/** The OAuth app's client id stored by the setup wizard (platform_settings "oauth.<family>.app"). */
export async function oauthClientId(tx: Tx, family: OAuthFamily): Promise<string | null> {
  return (await one<{ value: { client_id?: string } }>(tx, "SELECT value FROM platform_settings WHERE key = $1", [`oauth.${family}.app`]))?.value?.client_id ?? null;
}
