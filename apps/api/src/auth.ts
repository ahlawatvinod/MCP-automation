import type { FastifyReply, FastifyRequest } from "fastify";
import { ENGINE_SCOPES, hashApiKey, roleAllows, scopesAllow, type BrandRole, type Permission } from "@mikxx/core";
import type { Db } from "./db.ts";
import { forbidden, unauthorized } from "./errors.ts";
import { ACCESS_PREFIX, effectiveScopes } from "./services/oauth.ts";

export type Principal =
  | {
      kind: "user";
      id: string;
      email: string;
      name: string;
      isSuperadmin: boolean;
      memberships: Record<string, BrandRole>;
    }
  | {
      kind: "api_key";
      id: string;
      name: string;
      brandId: string | null;
      scopes: string[];
      clientKind: "mcp" | "service" | "engine" | "oauth";
      /** Set for the workflow engine: the run this request belongs to. */
      workflow?: { id: string; runId?: string };
      /** OAuth (Claude connector): the person behind the token. `id` is the same user id. */
      userId?: string;
      grantId?: string;
      oauthClientId?: string;
      /** RFC 8707 audience the token was issued for (the MCP server's URL). */
      resource?: string;
      expiresAt?: string;
    };

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

/** Actor fields for audit rows and approval requests. */
export function actorOf(p: Principal): { kind: "user" | "api_key" | "mcp" | "workflow"; id: string } {
  if (p.kind === "user") return { kind: "user", id: p.id };
  // OAuth principals carry the user's id, so audit rows and approval requests name the person.
  if (p.clientKind === "mcp" || p.clientKind === "oauth") return { kind: "mcp", id: p.id };
  if (p.clientKind === "engine") return { kind: "workflow", id: p.workflow?.id ?? p.id };
  return { kind: "api_key", id: p.id };
}

/**
 * Resolves the caller from a dashboard JWT (Authorization: Bearer <jwt>), a machine key
 * (Bearer mkx_...) or an OAuth access token (Bearer mko_at_..., Claude connector).
 * Memberships are re-read on every request so a revoked role takes effect immediately; an
 * OAuth token's scopes are its grant's scopes intersected with the user's current role.
 */
export function makeAuthenticate(db: Db) {
  return async function authenticate(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw unauthorized();
    const token = header.slice(7).trim();

    if (token.startsWith("mkx_")) {
      const row = await db.anonymous((tx) =>
        tx.query<{ id: string; brand_id: string | null; name: string; scopes: string[]; client_kind: "mcp" | "service" }>(
          "SELECT * FROM auth_find_api_key($1)",
          [hashApiKey(token)],
        ),
      );
      const k = row.rows[0];
      if (!k) throw unauthorized("Invalid or revoked API key");
      req.principal = { kind: "api_key", id: k.id, name: k.name, brandId: k.brand_id, scopes: k.scopes, clientKind: k.client_kind };
      return;
    }

    if (token.startsWith(ACCESS_PREFIX)) {
      const row = await db.anonymous((tx) =>
        tx.query<{
          grant_id: string; user_id: string; brand_id: string; client_id: string; client_name: string; scopes: string[];
          resource: string; expires_at: Date; is_superadmin: boolean; role: BrandRole | null;
        }>("SELECT * FROM auth_find_oauth_token($1)", [hashApiKey(token)]),
      );
      const g = row.rows[0];
      const scopes = g ? effectiveScopes(g.scopes, g.is_superadmin, g.role) : null;
      if (!g || !scopes) throw unauthorized("Invalid, expired or revoked access token");
      req.principal = {
        kind: "api_key",
        id: g.user_id,
        name: g.client_name,
        brandId: g.brand_id,
        scopes,
        clientKind: "oauth",
        userId: g.user_id,
        grantId: g.grant_id,
        oauthClientId: g.client_id,
        resource: g.resource,
        expiresAt: new Date(g.expires_at).toISOString(),
      };
      return;
    }
    if (token.startsWith("mko_")) throw unauthorized("Invalid, expired or revoked access token");

    let payload: { sub: string; email: string; name: string; sa: boolean; typ?: string; brand?: string; wf?: string; run?: string };
    try {
      payload = await req.jwtVerify();
    } catch {
      throw unauthorized("Invalid or expired session");
    }
    // Workflow engine: brand-bound machine principal minted in-process by the worker.
    if (payload.typ === "engine") {
      if (!payload.brand || !payload.wf) throw unauthorized("Malformed engine token");
      req.principal = {
        kind: "api_key",
        id: `engine:${payload.wf}`,
        name: `Workflow engine ${payload.wf}`,
        brandId: payload.brand,
        scopes: [...ENGINE_SCOPES],
        clientKind: "engine",
        workflow: { id: payload.wf, ...(payload.run ? { runId: payload.run } : {}) },
      };
      return;
    }
    const memberships = await db.anonymous((tx) =>
      tx.query<{ brand_id: string; role: BrandRole }>("SELECT brand_id, role FROM auth_user_memberships($1)", [payload.sub]),
    );
    req.principal = {
      kind: "user",
      id: payload.sub,
      email: payload.email,
      name: payload.name,
      isSuperadmin: payload.sa,
      memberships: Object.fromEntries(memberships.rows.map((m) => [m.brand_id, m.role])),
    };
  };
}

export function principal(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

/** Throws unless the caller holds `permission` on `brandId`. */
export function authorize(req: FastifyRequest, brandId: string, permission: Permission): Principal {
  const p = principal(req);
  if (p.kind === "user") {
    if (p.isSuperadmin) return p;
    const role = p.memberships[brandId];
    if (!role || !roleAllows(role, permission)) throw forbidden(`Missing ${permission} on this brand`);
    return p;
  }
  if (p.brandId !== brandId) throw forbidden("API key is not scoped to this brand");
  if (!scopesAllow(p.scopes, permission)) throw forbidden(`API key lacks scope ${permission}`);
  return p;
}

export function requireSuperadmin(req: FastifyRequest): Extract<Principal, { kind: "user" }> {
  const p = principal(req);
  if (p.kind !== "user" || !p.isSuperadmin) throw forbidden("Superadmin only");
  return p;
}

/** Humans only: machine clients can request approvals but never decide them. */
export function requireHuman(req: FastifyRequest): Extract<Principal, { kind: "user" }> {
  const p = principal(req);
  if (p.kind !== "user") throw forbidden("This action requires a signed-in person");
  return p;
}

/** Payload of the engine's short-lived token; sign with app.jwt.sign(payload, { expiresIn: "5m" }). */
export function engineTokenPayload(brandId: string, workflowId: string, runId?: string) {
  return { typ: "engine", sub: `engine:${workflowId}`, brand: brandId, wf: workflowId, ...(runId ? { run: runId } : {}) };
}
