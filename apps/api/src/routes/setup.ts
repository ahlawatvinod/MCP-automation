import type { FastifyInstance, FastifyRequest } from "fastify";
import { roleAllows, type Permission } from "@mikxx/core";
import { z } from "zod";
import { authorize, principal, requireHuman, requireSuperadmin, type Principal } from "../auth.ts";
import { audit, one, type Tx } from "../db.ts";
import { HttpError, badRequest, forbidden, notFound } from "../errors.ts";
import { BrandParams, doc, parse } from "../http.ts";
import "../services/setup-items/index.ts";
import { isDone } from "../services/setup-items/common.ts";
import { acceptInvite } from "../services/setup-items/superadmin.ts";
import { setupItem, setupItems, type SetupActionId, type SetupActionResult, type SetupContext, type SetupItem, type SetupScope } from "../services/setup.ts";

/**
 * Integration setup wizard. Serves the items registered in services/setup.ts generically:
 * platform items to superadmins, brand items to people holding each item's permission.
 * Machine clients never reach it. Every action is audited (setup.action); responses carry
 * masked values only. The only plaintext secrets ever returned are the freshly generated
 * webhook verify token and a new invite link, each once, in the action result.
 */
const ACTIONS = ["connect", "configure", "test", "refresh", "permissions", "disconnect"] as const;
const ItemParams = z.object({ itemId: z.string().regex(/^[a-z0-9-]{2,64}$/), action: z.enum(ACTIONS) });
const BrandItemParams = ItemParams.extend({ brandId: z.string().uuid() });
const ActionBody = z.object({ entryId: z.string().min(1).max(200).optional(), input: z.record(z.string(), z.unknown()).default({}) }).strict();
const Accept = z.object({ token: z.string().min(20).max(200), password: z.string().min(12).max(1024) }).strict();

type User = Extract<Principal, { kind: "user" }>;

function mayUse(p: User, brandId: string, item: SetupItem): boolean {
  if (p.isSuperadmin) return true;
  const role = p.memberships[brandId];
  return Boolean(role && item.permission && roleAllows(role, item.permission as Permission));
}

export default async function setupRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  const inScope = <T>(scope: SetupScope, brandId: string | null, fn: (tx: Tx) => Promise<T>) =>
    scope === "platform" ? db.platform(fn) : db.brand(brandId!, fn);

  async function describe(req: FastifyRequest, item: SetupItem, p: User, brandId: string | null) {
    const base = { id: item.id, scope: item.scope, group: item.group, title: item.title, order: item.order, permission: item.permission ?? null, informational: item.informational ?? false };
    try {
      // One short transaction per item: a slow or failing item cannot block the others.
      return await inScope(item.scope, brandId, async (tx) => {
        const ctx: SetupContext = { tx, deps, principal: p, req, brandId };
        return { ...base, status: await item.status(ctx), actions: await item.actions(ctx) };
      });
    } catch (e) {
      req.log.warn({ item: item.id, err: (e as Error).message }, "setup item status failed");
      return { ...base, status: { state: "error" as const, summary: "Status unavailable", error: { code: "status_failed", message: "Status unavailable", at: null } }, actions: [] };
    }
  }

  async function list(req: FastifyRequest, items: SetupItem[], p: User, brandId: string | null) {
    const out = [];
    for (const item of items) out.push(await describe(req, item, p, brandId));
    const counted = out.filter((i) => !i.informational);
    return { items: out, progress: { done: counted.filter((i) => isDone(i.status.state)).length, total: counted.length } };
  }

  async function runAction(req: FastifyRequest, item: SetupItem, p: User, brandId: string | null, action: SetupActionId, body: z.infer<typeof ActionBody>): Promise<SetupActionResult> {
    const allowed = await inScope(item.scope, brandId, (tx) => Promise.resolve(item.actions({ tx, deps, principal: p, req, brandId })));
    if (!allowed.some((a) => a.id === action)) throw badRequest(`${item.title} has no ${action} action`);
    const record = (meta: Record<string, unknown>) =>
      inScope(item.scope, brandId, (tx) =>
        audit(tx, { brandId, actorKind: "user", actorId: p.id, action: "setup.action", targetType: "setup_item", targetId: item.id, metadata: { action, entry_id: body.entryId ?? null, ...meta }, ip: req.ip }),
      );
    try {
      let out = item.runDirect ? await item.runDirect({ deps, principal: p, req, brandId }, action, body.input, body.entryId) : undefined;
      out ??= await inScope(item.scope, brandId, (tx) => item.run({ tx, deps, principal: p, req, brandId }, action, body.input, body.entryId));
      await record({ ok: out.ok, state: out.state, approval_id: out.approval_id ?? null });
      return out;
    } catch (e) {
      await record({ ok: false, error: e instanceof HttpError ? e.code : "internal" }).catch(() => undefined);
      throw e;
    }
  }

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/admin/setup", { schema: doc("setup", "Platform setup wizard: items, status and actions (superadmin)") }, async (req) => {
      const p = requireSuperadmin(req);
      return list(req, setupItems("platform"), p, null);
    });

    s.post("/v1/admin/setup/:itemId/:action", { schema: doc("setup", "Run a platform setup action (superadmin)", { params: ItemParams, body: ActionBody }) }, async (req, reply) => {
      const p = requireSuperadmin(req);
      const { itemId, action } = parse(ItemParams, req.params);
      const body = parse(ActionBody, req.body ?? {});
      const item = setupItem(itemId);
      if (!item || item.scope !== "platform") throw notFound("Setup item");
      const out = await runAction(req, item, p, null, action, body);
      return reply.status(out.state === "pending_approval" && out.approval_id ? 202 : 200).send(out.approval_id ? { ...out, approval_required: true } : out);
    });

    s.get("/v1/brands/:brandId/setup", { schema: doc("setup", "Brand setup wizard: the items the caller may manage", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const p = principal(req);
      if (p.kind !== "user") throw forbidden("This action requires a signed-in person");
      const items = setupItems("brand").filter((i) => mayUse(p, brandId, i));
      if (!items.length) throw forbidden("Missing integrations.manage on this brand");
      if (!(await db.brand(brandId, (tx) => one(tx, "SELECT 1 FROM brands WHERE id = $1", [brandId])))) throw notFound("Brand");
      return list(req, items, p, brandId);
    });

    s.post("/v1/brands/:brandId/setup/:itemId/:action", { schema: doc("setup", "Run a brand setup action (people only)", { params: BrandItemParams, body: ActionBody }) }, async (req, reply) => {
      const { brandId, itemId, action } = parse(BrandItemParams, req.params);
      const body = parse(ActionBody, req.body ?? {});
      const p = requireHuman(req);
      const item = setupItem(itemId);
      if (!item || item.scope !== "brand") throw notFound("Setup item");
      authorize(req, brandId, (item.permission ?? "brand.manage") as Permission);
      const out = await runAction(req, item, p, brandId, action, body);
      return reply.status(out.state === "pending_approval" && out.approval_id ? 202 : 200).send(out.approval_id ? { ...out, approval_required: true } : out);
    });
  });

  // Public: the invited person sets a password with the one-time token (no session yet).
  app.post(
    "/v1/auth/invite/accept",
    { schema: { ...doc("auth", "Accept an invitation and set a password", { body: Accept }), security: [] }, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const body = parse(Accept, req.body);
      return acceptInvite(deps, body.token, body.password, req.ip);
    },
  );
}
