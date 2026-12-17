import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorize, requireSuperadmin } from "../auth.ts";
import { many } from "../db.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { brandSummary, platformOverview } from "../services/analytics.ts";

const AuditQuery = z.object({
  action: z.string().max(100).optional(),
  target_type: z.string().max(60).optional(),
  before_id: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const SummaryQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

export default async function auditRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    // `action` matches exactly, or as a prefix when it ends with '.' or '*' (e.g. ads. or ads.*).
    s.get("/v1/brands/:brandId/audit", { schema: doc("audit", "Audit log (append-only)", { params: BrandParams, query: AuditQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(AuditQuery, req.query);
      authorize(req, brandId, "audit.read");
      const prefix = q.action && /[.*]$/.test(q.action) ? q.action.replace(/\*$/, "").replace(/[%_\\]/g, "\\$&") + "%" : null;
      const rows = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT id, actor_kind, actor_id, action, target_type, target_id, metadata, created_at FROM audit_log
            WHERE brand_id = $1
              AND ($2::text IS NULL OR action = $2) AND ($3::text IS NULL OR action LIKE $3)
              AND ($4::text IS NULL OR target_type = $4) AND ($5::bigint IS NULL OR id < $5)
            ORDER BY id DESC LIMIT $6`,
          [brandId, prefix ? null : (q.action ?? null), prefix, q.target_type ?? null, q.before_id ?? null, q.limit],
        ),
      );
      return { items: rows, next_before_id: rows.length === q.limit ? (rows[rows.length - 1] as { id: number }).id : null };
    });

    s.get("/v1/brands/:brandId/analytics/summary", { schema: doc("analytics", "Messages, consent, leads, campaigns, ads, escalations", { params: BrandParams, query: SummaryQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(SummaryQuery, req.query);
      authorize(req, brandId, "analytics.read");
      return db.brand(brandId, (tx) => brandSummary(tx, deps.now(), q.days));
    });

    s.get("/v1/admin/overview", { schema: doc("admin", "Per-brand counts, pending approvals, integration matrix") }, async (req) => {
      requireSuperadmin(req);
      return db.platform((tx) => platformOverview(tx));
    });
  });
}
