import type { FastifyInstance } from "fastify";
import { verifyPassword } from "@mikxx/core";
import { z } from "zod";
import { principal } from "../auth.ts";
import { audit } from "../db.ts";
import { unauthorized } from "../errors.ts";
import { doc, parse } from "../http.ts";

const Login = z.object({ email: z.string().email(), password: z.string().min(1) });

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app.deps;

  app.post(
    "/v1/auth/login",
    { schema: { ...doc("auth", "Sign in and receive a session token", { body: Login }), security: [] }, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const body = parse(Login, req.body);
      const user = await db.anonymous(async (tx) => (await tx.query("SELECT * FROM auth_find_user($1)", [body.email])).rows[0]);
      // Same error and similar timing whether or not the user exists.
      const ok = user ? verifyPassword(body.password, user.password_hash) : verifyPassword(body.password, "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
      if (!user || !ok || user.status !== "active") throw unauthorized("Invalid email or password");
      await db.platform(async (tx) => {
        await tx.query("UPDATE users SET last_login_at = now() WHERE id = $1", [user.id]);
        await audit(tx, { brandId: null, actorKind: "user", actorId: user.id, action: "auth.login", ip: req.ip });
      });
      const token = await app.jwt.sign({ sub: user.id, email: user.email, name: user.name, sa: user.is_superadmin });
      return { token, user: { id: user.id, email: user.email, name: user.name, is_superadmin: user.is_superadmin } };
    },
  );

  app.get("/v1/me", { schema: doc("auth", "Current principal and brand memberships"), preHandler: app.authenticate }, async (req) => {
    const p = principal(req);
    if (p.kind === "api_key" && p.clientKind === "oauth") {
      return {
        kind: "api_key", id: p.id, name: p.name, brand_id: p.brandId, scopes: p.scopes, client_kind: p.clientKind,
        user_id: p.userId, grant_id: p.grantId, client_id: p.oauthClientId, resource: p.resource, expires_at: p.expiresAt,
      };
    }
    if (p.kind === "api_key") return { kind: "api_key", id: p.id, name: p.name, brand_id: p.brandId, scopes: p.scopes, client_kind: p.clientKind };
    const brands = await db.anonymous(async (tx) => (await tx.query("SELECT * FROM auth_user_memberships($1)", [p.id])).rows);
    return { kind: "user", id: p.id, email: p.email, name: p.name, is_superadmin: p.isSuperadmin, brands };
  });
}
