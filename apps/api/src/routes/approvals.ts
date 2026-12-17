import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorize, principal, requireHuman } from "../auth.ts";
import { many } from "../db.ts";
import { forbidden } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { approvalSummary, decide, getApproval, listDecisions } from "../services/approvals.ts";

const ListQuery = Paging.extend({
  status: z.enum(["pending", "approved", "rejected", "expired", "cancelled", "executed", "failed"]).optional(),
  category: z.string().optional(),
});
const Decision = z.object({ decision: z.enum(["approve", "reject"]), comment: z.string().max(2000).optional() });

export default async function approvalRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (scoped) => {
    scoped.addHook("preHandler", app.authenticate);

    scoped.get("/v1/brands/:brandId/approvals", { schema: doc("approvals", "Brand approval queue", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "approvals.read");
      const items = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT * FROM approval_requests WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR category = $2)
           ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $3 OFFSET $4`,
          [q.status ?? null, q.category ?? null, q.limit, q.offset],
        ),
      );
      return { items };
    });

    scoped.get("/v1/brands/:brandId/approvals/:id", { schema: doc("approvals", "One approval request with its votes", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "approvals.read");
      return db.brand(brandId, async (tx) => ({ ...(await getApproval(tx, id)), decisions: await listDecisions(tx, id) }));
    });

    scoped.post("/v1/brands/:brandId/approvals/:id/decision", { schema: doc("approvals", "Approve or reject (people only)", { params: IdParams, body: Decision }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(Decision, req.body);
      const user = requireHuman(req);
      authorize(req, brandId, "approvals.decide");
      const out = await db.brand(brandId, (tx) => decide(tx, deps, id, user, body.decision, body.comment));
      return { ...approvalSummary(out.approval), executed: out.executed, execution: out.execution };
    });

    scoped.post("/v1/brands/:brandId/approvals/:id/cancel", { schema: doc("approvals", "Requester withdraws a pending request", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "approvals.request");
      return db.brand(brandId, async (tx) => {
        const a = await getApproval(tx, id);
        const isOwner = a.requested_by_id === p.id;
        const isAdmin = p.kind === "user" && (p.isSuperadmin || p.memberships[brandId] === "brand_admin");
        if (!isOwner && !isAdmin) throw forbidden("Only the requester or a brand admin can cancel");
        await tx.query("UPDATE approval_requests SET status = 'cancelled', decided_at = now() WHERE id = $1 AND status = 'pending'", [id]);
        return approvalSummary(await getApproval(tx, id));
      });
    });

    // Platform-level queue: superadmins see every brand's pending items plus platform changes.
    scoped.get("/v1/admin/approvals", { schema: doc("admin", "All pending approvals across brands (superadmin)", { query: ListQuery }) }, async (req) => {
      const p = principal(req);
      if (p.kind !== "user" || !p.isSuperadmin) throw forbidden("Superadmin only");
      const q = parse(ListQuery, req.query);
      const items = await db.platform((tx) =>
        many(
          tx,
          `SELECT a.*, b.name AS brand_name FROM approval_requests a LEFT JOIN brands b ON b.id = a.brand_id
            WHERE ($1::text IS NULL OR a.status = $1) ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT $2 OFFSET $3`,
          [q.status ?? "pending", q.limit, q.offset],
        ),
      );
      return { items };
    });

    scoped.post("/v1/admin/approvals/:id/decision", { schema: doc("admin", "Decide a platform-level approval (superadmin)", { body: Decision }) }, async (req) => {
      const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
      const body = parse(Decision, req.body);
      const user = requireHuman(req);
      if (!user.isSuperadmin) throw forbidden("Superadmin only");
      const out = await db.platform((tx) => decide(tx, deps, id, user, body.decision, body.comment));
      return { ...approvalSummary(out.approval), executed: out.executed, execution: out.execution };
    });
  });
}
