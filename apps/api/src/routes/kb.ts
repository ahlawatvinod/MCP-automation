import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { notFound } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { createDocument, getDocumentContent, searchKb, updateDocument } from "../services/kb.ts";

const NewDoc = z.object({
  title: z.string().min(1).max(300),
  content: z.string().min(1).max(500_000),
  source_url: z.string().url().max(2000).optional(),
  tags: z.array(z.string().max(50)).max(30).optional(),
  status: z.enum(["draft", "published", "archived"]).optional(),
});
const DocPatch = NewDoc.partial();
const ListQuery = Paging.extend({ status: z.enum(["draft", "published", "archived"]).optional(), tag: z.string().optional() });
const SearchQuery = z.object({ q: z.string().min(1).max(500), limit: z.coerce.number().int().min(1).max(20).default(5) });

export default async function kbRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (r) => {
    r.addHook("preHandler", app.authenticate);

    r.get("/v1/brands/:brandId/kb/documents", { schema: doc("knowledge", "List knowledge documents", { params: BrandParams, query: ListQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(ListQuery, req.query);
      authorize(req, brandId, "kb.read");
      const items = await db.brand(brandId, (tx) =>
        many(
          tx,
          `SELECT d.id, d.title, d.source_url, d.tags, d.status, d.version, d.created_at, d.updated_at,
                  d.approved_by, d.approved_at, d.last_edited_by_kind,
                  (SELECT count(*)::int FROM kb_chunks k WHERE k.document_id = d.id) AS chunks
             FROM kb_documents d
            WHERE ($1::text IS NULL OR d.status = $1) AND ($2::text IS NULL OR $2 = ANY(d.tags))
            ORDER BY d.updated_at DESC LIMIT $3 OFFSET $4`,
          [q.status ?? null, q.tag ?? null, q.limit, q.offset],
        ),
      );
      return { items };
    });

    r.post("/v1/brands/:brandId/kb/documents", { schema: doc("knowledge", "Add a document (chunked for retrieval; machine clients always create drafts)", { params: BrandParams, body: NewDoc }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewDoc, req.body);
      const p = authorize(req, brandId, "kb.write");
      const created = await db.brand(brandId, (tx) => createDocument(tx, brandId, body, actorOf(p)));
      return reply.status(201).send(created);
    });

    r.get("/v1/brands/:brandId/kb/documents/:id", { schema: doc("knowledge", "Get a document with its content", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "kb.read");
      return db.brand(brandId, async (tx) => {
        const d = await one(tx, "SELECT * FROM kb_documents WHERE id = $1", [id]);
        if (!d) throw notFound("Document");
        return { ...d, content: await getDocumentContent(tx, id) };
      });
    });

    r.put("/v1/brands/:brandId/kb/documents/:id", { schema: doc("knowledge", "Update a document (bumps version)", { params: IdParams, body: DocPatch }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(DocPatch, req.body);
      const p = authorize(req, brandId, "kb.write");
      return db.brand(brandId, (tx) => updateDocument(tx, brandId, id, body, actorOf(p)));
    });

    // Publishing is a person's decision: machine clients create drafts, a person publishes.
    r.post("/v1/brands/:brandId/kb/documents/:id/publish", { schema: doc("knowledge", "Publish a draft (signed-in person; makes it available to the AI)", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "kb.write");
      const user = requireHuman(req);
      return db.brand(brandId, (tx) => updateDocument(tx, brandId, id, { status: "published" }, { kind: "user", id: user.id }));
    });

    r.delete("/v1/brands/:brandId/kb/documents/:id", { schema: doc("knowledge", "Delete a document", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "kb.write");
      const a = actorOf(p);
      await db.brand(brandId, async (tx) => {
        const d = await one<{ title: string }>(tx, "DELETE FROM kb_documents WHERE id = $1 RETURNING title", [id]);
        if (!d) throw notFound("Document");
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "kb.document_deleted", targetType: "kb_document", targetId: id, metadata: { title: d.title } });
      });
      return reply.status(204).send();
    });

    r.get("/v1/brands/:brandId/kb/search", { schema: doc("knowledge", "Full-text ranked chunks (published documents)", { params: BrandParams, query: SearchQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(SearchQuery, req.query);
      authorize(req, brandId, "kb.read");
      const items = await db.brand(brandId, (tx) => searchKb(tx, q.q, q.limit));
      return { items };
    });
  });
}
