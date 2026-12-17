import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { MACHINE_GRANTABLE, ROLE_PERMISSIONS, type BrandRole } from "@mikxx/core";
import type { Config } from "../config.ts";
import { audit, many, one, type Tx } from "../db.ts";

/**
 * OAuth 2.1 authorization server for the Claude connector: authorization code + PKCE (S256),
 * dynamic client registration (RFC 7591), resource indicators (RFC 8707), revocation (RFC 7009).
 * Tokens are opaque random strings; only SHA-256 hashes are stored. Access tokens live 1 hour,
 * refresh tokens 30 days and rotate on every use; replaying a rotated refresh token revokes
 * the whole grant. A grant is one person's consent for one client on one brand.
 */
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const CODE_TTL_S = 60;
export const REQUEST_TTL_S = 600;

export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const OFFLINE_ACCESS = "offline_access";
/** Scopes a person can grant to an OAuth client: the same bound as machine API keys. */
export const OAUTH_SCOPES: readonly string[] = MACHINE_GRANTABLE;

export const ACCESS_PREFIX = "mko_at_";
export const REFRESH_PREFIX = "mko_rt_";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const rand = (n = 32) => randomBytes(n).toString("base64url");

export const newAccessToken = () => ACCESS_PREFIX + rand();
export const newRefreshToken = () => REFRESH_PREFIX + rand();
export const newCode = () => rand();
export const newClientId = () => `mkc_${randomBytes(12).toString("hex")}`;
export function newClientSecret(): { secret: string; prefix: string } {
  const prefix = `mkcs_${randomBytes(3).toString("hex")}`;
  return { secret: `${prefix}_${rand(24)}`, prefix };
}

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
  body() {
    return { error: this.error, error_description: this.description };
  }
}

// URLs ---------------------------------------------------------------------------------------

/** RFC 8707 canonical form: lowercase scheme and host, no default port, no trailing slash, no fragment. */
export function canonicalResource(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.hash || u.username || u.password) return null;
  const port = u.port && !((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) ? `:${u.port}` : "";
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.hostname.toLowerCase()}${port}${path}${u.search}`;
}

export const issuerOf = (config: Config) => config.PUBLIC_BASE_URL.replace(/\/+$/, "");
export const mcpResourceOf = (config: Config) => canonicalResource(config.MCP_PUBLIC_URL)!;
export const dashboardOf = (config: Config) => (config.DASHBOARD_URL ?? config.PUBLIC_BASE_URL).replace(/\/+$/, "");

function parseUrl(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function isLoopback(uri: string): boolean {
  const u = parseUrl(uri);
  return !!u && u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname) && !u.hash;
}

export function extraRedirects(config: Config): string[] {
  return config.OAUTH_EXTRA_REDIRECT_URIS.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Dynamic registration allowlist: claude.ai's callback, loopback (Claude Code), or OAUTH_EXTRA_REDIRECT_URIS. */
export function dcrRedirectAllowed(uri: string, config: Config): boolean {
  return uri === CLAUDE_CALLBACK || isLoopback(uri) || extraRedirects(config).includes(uri);
}

/** Superadmin-created clients: any https URI without a fragment, or loopback. */
export function adminRedirectAllowed(uri: string): boolean {
  const u = parseUrl(uri);
  return !!u && !u.hash && (u.protocol === "https:" || isLoopback(uri));
}

/** Exact match, except that loopback URIs ignore the port (RFC 8252 section 7.3). */
export function redirectMatches(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true;
  if (!isLoopback(given)) return false;
  const g = new URL(given);
  return registered.some((r) => {
    if (!isLoopback(r)) return false;
    const u = new URL(r);
    return u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
  });
}

export function withParams(uri: string, params: Record<string, string | undefined | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
  return u.toString();
}

// PKCE and secrets ---------------------------------------------------------------------------

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function verifyPkce(verifier: string | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(pkceS256(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function secretMatches(secret: string | undefined, hash: string | null): boolean {
  if (!secret || !hash) return false;
  const a = Buffer.from(sha256(secret));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Scopes -------------------------------------------------------------------------------------

/** Known grantable scopes in the request (unknown ones dropped); none known means all. */
export function parseScopes(raw: string | undefined): { scopes: string[]; offline: boolean } {
  const words = (raw ?? "").split(/\s+/).filter(Boolean);
  const known = OAUTH_SCOPES.filter((s) => words.includes(s));
  return { scopes: known.length ? known : [...OAUTH_SCOPES], offline: words.includes(OFFLINE_ACCESS) };
}

/** What a person may grant on a brand: superadmin everything grantable, others their role's grantable permissions. */
export function grantableFor(isSuperadmin: boolean, role: BrandRole | null | undefined): string[] {
  if (isSuperadmin) return [...OAUTH_SCOPES];
  if (!role) return [];
  const perms = ROLE_PERMISSIONS[role] as readonly string[];
  return OAUTH_SCOPES.filter((s) => perms.includes(s));
}

/** Effective scopes at request time: grant ∩ the user's current role. Null when the user lost access. */
export function effectiveScopes(grantScopes: readonly string[], isSuperadmin: boolean, role: BrandRole | null): string[] | null {
  if (!isSuperadmin && !role) return null;
  const allowed = grantableFor(isSuperadmin, role);
  return grantScopes.filter((s) => allowed.includes(s));
}

// Rows ---------------------------------------------------------------------------------------

export interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  secret_hash: string | null;
  created_via: "dcr" | "admin";
  disabled_at: string | null;
}

export interface GrantRow {
  id: string;
  brand_id: string;
  user_id: string;
  client_id: string;
  client_name: string;
  scopes: string[];
  resource: string;
  revoked_at: string | null;
}

export async function findClient(tx: Tx, clientId: string | undefined): Promise<ClientRow | null> {
  if (!clientId || clientId.length > 100) return null;
  return one<ClientRow>(tx, "SELECT * FROM oauth_clients WHERE client_id = $1", [clientId]);
}

/** Issues a fresh access + refresh token pair for a grant. */
export async function issueTokens(tx: Tx, grant: Pick<GrantRow, "id" | "brand_id">): Promise<{ access: string; refresh: string; refreshId: string }> {
  const access = newAccessToken();
  const refresh = newRefreshToken();
  await tx.query(
    `INSERT INTO oauth_tokens (token_hash, kind, grant_id, brand_id, expires_at) VALUES ($1,'access',$2,$3, now() + make_interval(secs => $4))`,
    [sha256(access), grant.id, grant.brand_id, ACCESS_TTL_S],
  );
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO oauth_tokens (token_hash, kind, grant_id, brand_id, expires_at) VALUES ($1,'refresh',$2,$3, now() + make_interval(secs => $4)) RETURNING id`,
    [sha256(refresh), grant.id, grant.brand_id, REFRESH_TTL_S],
  );
  return { access, refresh, refreshId: r!.id };
}

/** Revokes a grant and every token issued under it. */
export async function revokeGrant(
  tx: Tx,
  grantId: string,
  opts: { by: string | null; reason: string; actorKind: "user" | "mcp" | "system"; actorId: string | null; ip?: string | null },
): Promise<boolean> {
  const g = await one<{ brand_id: string; user_id: string; client_id: string }>(
    tx,
    "UPDATE oauth_grants SET revoked_at = now(), revoked_by = $2, revoke_reason = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING brand_id, user_id, client_id",
    [grantId, opts.by, opts.reason],
  );
  await tx.query("UPDATE oauth_tokens SET revoked_at = now() WHERE grant_id = $1 AND revoked_at IS NULL", [grantId]);
  if (!g) return false;
  await audit(tx, {
    brandId: g.brand_id,
    actorKind: opts.actorKind,
    actorId: opts.actorId,
    action: "oauth.grant_revoked",
    targetType: "oauth_grant",
    targetId: grantId,
    metadata: { reason: opts.reason, user_id: g.user_id, client_id: g.client_id },
    ip: opts.ip ?? null,
  });
  return true;
}

/** Counts for the setup wizard card. */
export async function connectorCounts(tx: Tx): Promise<{ api_keys: number; grants: number; clients: number }> {
  const [r] = await many<{ api_keys: number; grants: number; clients: number }>(
    tx,
    `SELECT (SELECT count(*) FROM api_keys WHERE client_kind = 'mcp' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS api_keys,
            (SELECT count(*) FROM oauth_grants WHERE revoked_at IS NULL) AS grants,
            (SELECT count(*) FROM oauth_clients WHERE disabled_at IS NULL) AS clients`,
  );
  return r!;
}
