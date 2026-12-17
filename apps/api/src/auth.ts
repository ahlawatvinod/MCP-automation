import type { FastifyReply, FastifyRequest } from "fastify";
import { hashApiKey, roleAllows, scopesAllow, type BrandRole, type Permission } from "@mikxx/core";
import type { Db } from "./db.ts";
import { forbidden, unauthorized } from "./errors.ts";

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
      clientKind: "mcp" | "n8n" | "service";
    };

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

/** Actor fields for audit rows and approval requests. */
export function actorOf(p: Principal): { kind: "user" | "api_key" | "mcp" | "workflow"; id: string } {
  if (p.kind === "user") return { kind: "user", id: p.id };
  if (p.clientKind === "mcp") return { kind: "mcp", id: p.id };
  if (p.clientKind === "n8n") return { kind: "workflow", id: p.id };
  return { kind: "api_key", id: p.id };
}

/**
 * Resolves the caller from either a dashboard JWT (Authorization: Bearer <jwt>) or a
 * machine key (Authorization: Bearer mkx_...). Memberships are re-read on every request
 * so a revoked role takes effect immediately.
 */
export function makeAuthenticate(db: Db) {
  return async function authenticate(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw unauthorized();
    const token = header.slice(7).trim();

    if (token.startsWith("mkx_")) {
      const row = await db.anonymous((tx) =>
        tx.query<{ id: string; brand_id: string | null; name: string; scopes: string[]; client_kind: "mcp" | "n8n" | "service" }>(
          "SELECT * FROM auth_find_api_key($1)",
          [hashApiKey(token)],
        ),
      );
      const k = row.rows[0];
      if (!k) throw unauthorized("Invalid or revoked API key");
      req.principal = { kind: "api_key", id: k.id, name: k.name, brandId: k.brand_id, scopes: k.scopes, clientKind: k.client_kind };
      return;
    }

    let payload: { sub: string; email: string; name: string; sa: boolean };
    try {
      payload = await req.jwtVerify();
    } catch {
      throw unauthorized("Invalid or expired session");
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
