import type { FastifyInstance } from "fastify";
import { BRAND_ROLES, MACHINE_GRANTABLE, generateApiKey, hashPassword } from "@mikxx/core";
import { z } from "zod";
import { authorize, principal, requireSuperadmin } from "../auth.ts";
import { audit, elevated, many, one, platformSetting } from "../db.ts";
import { badRequest, conflict, forbidden, notFound, policyDenied } from "../errors.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { registerExecutor, requestApproval } from "../services/approvals.ts";

const NewBrand = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1).max(120),
  website_url: z.string().url().optional(),
  timezone: z.string().default("Asia/Kolkata"),
  default_locale: z.string().default("en"),
});
const BrandPatch = z.object({
  name: z.string().min(1).max(120).optional(),
  website_url: z.string().url().nullable().optional(),
  status: z.enum(["active", "suspended", "archived"]).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
const NewUser = z.object({ email: z.string().email(), name: z.string().min(1), password: z.string().min(12), is_superadmin: z.boolean().default(false) });
const Membership = z.object({ user_id: z.string().uuid(), role: z.enum(BRAND_ROLES) });
const NewApiKey = z.object({
  name: z.string().min(1).max(80),
  client_kind: z.enum(["mcp", "service"]),
  scopes: z.array(z.enum(MACHINE_GRANTABLE as [string, ...string[]])).min(1),
  /** Optional expiry; the key stops working afterwards (no expiry when omitted). */
  expires_in_days: z.number().int().min(1).max(3650).optional(),
});

export default async function brandRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;
  app.addHook("preHandler", async (req, reply) => {
    if (req.url.startsWith("/v1/brands") || req.url.startsWith("/v1/admin")) await app.authenticate(req, reply);
  });

  // Brands -------------------------------------------------------------------
  app.get("/v1/brands", { schema: doc("brands", "Brands visible to the caller") }, async (req) => {
    const p = principal(req);
    if (p.kind === "user" && p.isSuperadmin) {
      return { items: await db.platform((tx) => many(tx, "SELECT * FROM brands ORDER BY name")) };
    }
    const ids = p.kind === "user" ? Object.keys(p.memberships) : p.brandId ? [p.brandId] : [];
    const items = [];
    for (const id of ids) items.push(await db.brand(id, (tx) => one(tx, "SELECT * FROM brands WHERE id = $1", [id])));
    return { items: items.filter(Boolean) };
  });

  app.post("/v1/brands", { schema: doc("brands", "Create a brand (superadmin)", { body: NewBrand }) }, async (req, reply) => {
    const admin = requireSuperadmin(req);
    const body = parse(NewBrand, req.body);
    const brand = await db.platform(async (tx) => {
      const exists = await one(tx, "SELECT 1 FROM brands WHERE slug = $1", [body.slug]);
      if (exists) throw conflict("Slug already in use");
      const b = await one<{ id: string }>(
        tx,
        "INSERT INTO brands (slug, name, website_url, timezone, default_locale) VALUES ($1,$2,$3,$4,$5) RETURNING *",
        [body.slug, body.name, body.website_url ?? null, body.timezone, body.default_locale],
      );
      // Every brand starts with all integrations disabled and a zero ad budget.
      for (const provider of ["whatsapp", "meta_graph", "meta_marketing", "anthropic"]) {
        await tx.query("INSERT INTO integrations (brand_id, provider) VALUES ($1,$2)", [b!.id, provider]);
      }
      await tx.query("INSERT INTO ad_budgets (brand_id) VALUES ($1)", [b!.id]);
      await audit(tx, { brandId: b!.id, actorKind: "user", actorId: admin.id, action: "brand.created", targetType: "brand", targetId: b!.id });
      return b;
    });
    return reply.status(201).send(brand);
  });

  app.get("/v1/brands/:brandId", { schema: doc("brands", "Get a brand", { params: BrandParams }) }, async (req) => {
    const { brandId } = parse(BrandParams, req.params);
    authorize(req, brandId, "brand.read");
    const b = await db.brand(brandId, (tx) => one(tx, "SELECT * FROM brands WHERE id = $1", [brandId]));
    if (!b) throw notFound("Brand");
    return b;
  });

  app.patch("/v1/brands/:brandId", { schema: doc("brands", "Update brand profile (superadmin)", { params: BrandParams, body: BrandPatch }) }, async (req) => {
    const admin = requireSuperadmin(req);
    const { brandId } = parse(BrandParams, req.params);
    const body = parse(BrandPatch, req.body);
    return db.platform(async (tx) => {
      const b = await one(
        tx,
        `UPDATE brands SET name = coalesce($2, name), website_url = CASE WHEN $3::boolean THEN $4 ELSE website_url END,
           status = coalesce($5, status), settings = settings || coalesce($6::jsonb, '{}'::jsonb) WHERE id = $1 RETURNING *`,
        [brandId, body.name ?? null, body.website_url !== undefined, body.website_url ?? null, body.status ?? null, body.settings ?? null],
      );
      if (!b) throw notFound("Brand");
      await audit(tx, { brandId, actorKind: "user", actorId: admin.id, action: "brand.updated", targetType: "brand", targetId: brandId, metadata: body });
      return b;
    });
  });

  // Users and memberships ------------------------------------------------------
  app.post("/v1/admin/users", { schema: doc("admin", "Create a user (superadmin)", { body: NewUser }) }, async (req, reply) => {
    const admin = requireSuperadmin(req);
    const body = parse(NewUser, req.body);
    // New superadmins only through Setup → Second superadmin: a bootstrap invite while one exists,
    // otherwise a superadmin.grant approval decided by a different superadmin.
    if (body.is_superadmin) {
      throw policyDenied("superadmin_via_setup", "Superadmins are added in Setup → Second superadmin (invite; a second superadmin's approval once two exist), not here.");
    }
    const user = await db.platform(async (tx) => {
      if (await one(tx, "SELECT 1 FROM users WHERE email = $1", [body.email])) throw conflict("Email already registered");
      const u = await one<{ id: string }>(
        tx,
        "INSERT INTO users (email, name, password_hash, is_superadmin) VALUES ($1,$2,$3,$4) RETURNING id, email, name, is_superadmin, status, created_at",
        [body.email, body.name, hashPassword(body.password), body.is_superadmin],
      );
      await audit(tx, { brandId: null, actorKind: "user", actorId: admin.id, action: "user.created", targetType: "user", targetId: u!.id, metadata: { is_superadmin: body.is_superadmin } });
      return u;
    });
    return reply.status(201).send(user);
  });

  app.get("/v1/admin/users", { schema: doc("admin", "List users (superadmin)") }, async (req) => {
    requireSuperadmin(req);
    return { items: await db.platform((tx) => many(tx, "SELECT id, email, name, is_superadmin, status, last_login_at, created_at FROM users ORDER BY email")) };
  });

  app.get("/v1/brands/:brandId/members", { schema: doc("brands", "Brand members", { params: BrandParams }) }, async (req) => {
    const { brandId } = parse(BrandParams, req.params);
    authorize(req, brandId, "brand.read");
    return {
      items: await db.brand(brandId, (tx) =>
        many(tx, "SELECT m.user_id, m.role, u.email, u.name FROM brand_memberships m JOIN users u ON u.id = m.user_id ORDER BY u.email"),
      ),
    };
  });

  // Role changes go through the approval queue (admin change). Superadmins apply directly.
  app.put("/v1/brands/:brandId/members", { schema: doc("brands", "Grant or change a member's role", { params: BrandParams, body: Membership }) }, async (req, reply) => {
    const { brandId } = parse(BrandParams, req.params);
    const body = parse(Membership, req.body);
    const p = authorize(req, brandId, "brand.manage");
    if (p.kind === "user" && p.isSuperadmin) {
      await db.platform((tx) => applyMembership(tx, brandId, body.user_id, body.role, p.id));
      return { applied: true };
    }
    const approval = await db.brand(brandId, (tx) =>
      requestApproval(tx, deps, {
        brandId,
        action: "brand.member_role",
        title: `Set role ${body.role} for user ${body.user_id}`,
        payload: { brand_id: brandId, user_id: body.user_id, role: body.role },
        requestedBy: p,
        targetType: "user",
        targetId: body.user_id,
      }),
    );
    return reply.status(202).send({ approval_required: true, approval_id: approval.id });
  });

  // Machine API keys (MCP, external services). Issuing one is an approval-gated admin change unless superadmin.
  app.post("/v1/brands/:brandId/api-keys", { schema: doc("brands", "Issue an API key for MCP or an external service", { params: BrandParams, body: NewApiKey }) }, async (req, reply) => {
    const { brandId } = parse(BrandParams, req.params);
    const body = parse(NewApiKey, req.body);
    const p = authorize(req, brandId, "brand.manage");
    if (p.kind !== "user") throw forbidden("Machine clients cannot issue keys");
    if (!p.isSuperadmin) {
      const approval = await db.brand(brandId, (tx) =>
        requestApproval(tx, deps, { brandId, action: "api_key.create", title: `Issue ${body.client_kind} key "${body.name}"`, payload: { brand_id: brandId, ...body }, requestedBy: p }),
      );
      return reply.status(202).send({ approval_required: true, approval_id: approval.id, note: "The key is shown once to the approver who completes the request." });
    }
    const created = await db.platform((tx) => issueKey(tx, brandId, body, p.id));
    return reply.status(201).send(created);
  });

  app.get("/v1/brands/:brandId/api-keys", { schema: doc("brands", "List API keys (no secrets)", { params: BrandParams }) }, async (req) => {
    const { brandId } = parse(BrandParams, req.params);
    authorize(req, brandId, "brand.manage");
    return { items: await db.brand(brandId, (tx) => many(tx, "SELECT id, name, prefix, scopes, client_kind, last_used_at, expires_at, revoked_at, created_at, (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS active FROM api_keys ORDER BY created_at DESC")) };
  });

  app.delete("/v1/brands/:brandId/api-keys/:keyId", { schema: doc("brands", "Revoke an API key") }, async (req) => {
    const { brandId, keyId } = parse(z.object({ brandId: z.string().uuid(), keyId: z.string().uuid() }), req.params);
    const p = authorize(req, brandId, "brand.manage");
    await db.platform(async (tx) => {
      const r = await tx.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND brand_id = $2 AND revoked_at IS NULL", [keyId, brandId]);
      if (!r.rowCount) throw notFound("API key");
      await audit(tx, { brandId, actorKind: p.kind === "user" ? "user" : "api_key", actorId: p.id, action: "api_key.revoked", targetType: "api_key", targetId: keyId });
    });
    return { revoked: true };
  });

  // Platform switches (superadmin; live mode needs two superadmin approvals) -----
  app.get("/v1/admin/settings", { schema: doc("admin", "Platform settings") }, async (req) => {
    requireSuperadmin(req);
    return db.platform(async (tx) => ({
      live_mode: await platformSetting(tx, "live_mode", false),
      outbound_paused: await platformSetting(tx, "outbound_paused", false),
      default_rate_limits: await platformSetting(tx, "default_rate_limits", {}),
    }));
  });

  // Pausing is always immediate (safety); enabling live mode goes through approval.
  app.post("/v1/admin/outbound-pause", { schema: doc("admin", "Emergency stop or resume all outbound messaging", { body: z.object({ paused: z.boolean() }) }) }, async (req) => {
    const admin = requireSuperadmin(req);
    const { paused } = parse(z.object({ paused: z.boolean() }), req.body);
    await db.platform(async (tx) => {
      await tx.query("UPDATE platform_settings SET value = $1, updated_by = $2, updated_at = now() WHERE key = 'outbound_paused'", [JSON.stringify(paused), admin.id]);
      await audit(tx, { brandId: null, actorKind: "user", actorId: admin.id, action: paused ? "platform.outbound_paused" : "platform.outbound_resumed" });
    });
    return { outbound_paused: paused };
  });

  app.post("/v1/admin/live-mode", { schema: doc("admin", "Request turning live mode on or off", { body: z.object({ enabled: z.boolean(), justification: z.string().min(10) }) }) }, async (req, reply) => {
    const admin = requireSuperadmin(req);
    const body = parse(z.object({ enabled: z.boolean(), justification: z.string().min(10) }), req.body);
    if (!body.enabled) {
      await db.platform(async (tx) => {
        await tx.query("UPDATE platform_settings SET value = 'false', updated_by = $1, updated_at = now() WHERE key = 'live_mode'", [admin.id]);
        await audit(tx, { brandId: null, actorKind: "user", actorId: admin.id, action: "platform.live_mode_off" });
      });
      return { live_mode: false };
    }
    const approval = await db.platform((tx) =>
      requestApproval(tx, deps, { brandId: null, action: "platform.live_mode", title: "Turn on platform live mode", payload: { enabled: true }, requestedBy: admin, justification: body.justification, targetType: "platform", targetId: "live_mode" }),
    );
    return reply.status(202).send({ approval_required: true, approval_id: approval.id });
  });

  // Executors ----------------------------------------------------------------------
  registerExecutor("brand.member_role", async (payload, { tx, approval }) => {
    if (payload.brand_id !== approval.brand_id) throw new Error("Payload brand does not match the approval's brand");
    await elevated(tx, () => applyMembership(tx, String(payload.brand_id), String(payload.user_id), String(payload.role), approval.requested_by_id));
    return { applied: true };
  });
  registerExecutor("api_key.create", async (payload, { tx, approval }) => {
    const body = parse(NewApiKey, payload);
    if (payload.brand_id !== approval.brand_id) throw new Error("Payload brand does not match the approval's brand");
    const created = await elevated(tx, () => issueKey(tx, String(payload.brand_id), body, null));
    // The plaintext key goes to the approver once (_ephemeral is never stored).
    return { key_id: created.id, prefix: created.prefix, requested_by: approval.requested_by_id, _ephemeral: { api_key: created.key } };
  });
  registerExecutor("platform.live_mode", async (_payload, { tx }) => {
    await tx.query("UPDATE platform_settings SET value = 'true', updated_at = now() WHERE key = 'live_mode'");
    return { live_mode: true };
  });
}

async function applyMembership(tx: import("../db.ts").Tx, brandId: string, userId: string, role: string, actorId: string | null) {
  if (!(BRAND_ROLES as readonly string[]).includes(role)) throw badRequest("Unknown role");
  await tx.query(
    `INSERT INTO brand_memberships (user_id, brand_id, role) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, brand_id) DO UPDATE SET role = EXCLUDED.role`,
    [userId, brandId, role],
  );
  await audit(tx, { brandId, actorKind: actorId ? "user" : "system", actorId, action: "brand.member_role_set", targetType: "user", targetId: userId, metadata: { role } });
}

async function issueKey(
  tx: import("../db.ts").Tx,
  brandId: string,
  body: { name: string; client_kind: "mcp" | "service"; scopes: string[]; expires_in_days?: number },
  actorId: string | null,
) {
  const { key, prefix, hash } = generateApiKey(body.client_kind);
  const row = await one<{ id: string; expires_at: string | null }>(
    tx,
    `INSERT INTO api_keys (brand_id, name, prefix, key_hash, scopes, client_kind, created_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(days => $8::int) END) RETURNING id, expires_at`,
    [brandId, body.name, prefix, hash, body.scopes, body.client_kind, actorId, body.expires_in_days ?? null],
  );
  await audit(tx, { brandId, actorKind: actorId ? "user" : "system", actorId, action: "api_key.created", targetType: "api_key", targetId: row!.id, metadata: { prefix, scopes: body.scopes, expires_at: row!.expires_at } });
  return { id: row!.id, prefix, key, scopes: body.scopes, expires_at: row!.expires_at, note: "Store this key now; it is not shown again." };
}
