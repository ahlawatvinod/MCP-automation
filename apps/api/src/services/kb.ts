import { audit, many, one, type Tx } from "../db.ts";
import { notFound } from "../errors.ts";

/**
 * Knowledge base: documents split into overlapping chunks, searched with Postgres
 * full-text search ('simple' config so Hinglish and mixed scripts are not stemmed away).
 */
export const CHUNK_SIZE = 800;
export const CHUNK_OVERLAP = 120;

export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      // Prefer to break at a paragraph, then sentence, then word boundary.
      const window = clean.slice(start, end);
      const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "));
      if (cut > size * 0.5) end = start + cut + 1;
      else {
        const space = window.lastIndexOf(" ");
        if (space > size * 0.5) end = start + space;
      }
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
    // Do not start mid-word.
    const nextSpace = clean.indexOf(" ", start);
    if (nextSpace !== -1 && nextSpace - start < 40) start = nextSpace + 1;
  }
  return chunks.filter(Boolean);
}

export interface KbDocInput {
  title: string;
  content: string;
  source_url?: string | null;
  tags?: string[];
  status?: "draft" | "published" | "archived";
}

export type KbActor = { kind: "user" | "api_key" | "mcp" | "workflow"; id: string };

/**
 * Approval rule: only knowledge a person approved reaches Claude (searchKb reads published
 * documents only). A signed-in person with kb.write publishes directly and is recorded as the
 * approver. Machine clients (API keys, MCP, the workflow engine) can create drafts, edit
 * (which takes a published document back to draft) and archive, but never publish.
 */
function isPerson(actor: KbActor): boolean {
  return actor.kind === "user";
}

export async function createDocument(tx: Tx, brandId: string, d: KbDocInput, actor: KbActor) {
  const requested = d.status ?? "published";
  const status = isPerson(actor) || requested === "archived" ? requested : "draft";
  const approved = status === "published";
  const doc = await one<{ id: string; version: number; status: string }>(
    tx,
    `INSERT INTO kb_documents (brand_id, title, source_url, tags, status, approved_by, approved_at, last_edited_by_kind)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [brandId, d.title, d.source_url ?? null, d.tags ?? [], status, approved ? actor.id : null, approved ? new Date() : null, actor.kind],
  );
  const chunks = await writeChunks(tx, brandId, doc!.id, d.content);
  const reviewRequired = !isPerson(actor) && requested === "published";
  await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "kb.document_created", targetType: "kb_document", targetId: doc!.id, metadata: { chunks, status, ...(reviewRequired ? { review_required: true } : {}) } });
  return { ...doc!, chunks, review_required: reviewRequired };
}

export async function updateDocument(tx: Tx, brandId: string, id: string, d: Partial<KbDocInput>, actor: KbActor) {
  const cur = await one<{ title: string; source_url: string | null; tags: string[]; status: "draft" | "published" | "archived" }>(
    tx,
    "SELECT title, source_url, tags, status FROM kb_documents WHERE id = $1 FOR UPDATE",
    [id],
  );
  if (!cur) throw notFound("Document");
  // A re-chunk with identical content (worker reindex) is not an edit.
  const contentChanged = d.content !== undefined && d.content !== (await getDocumentContent(tx, id));
  const edited =
    contentChanged ||
    (d.title !== undefined && d.title !== cur.title) ||
    (d.source_url !== undefined && d.source_url !== cur.source_url) ||
    (d.tags !== undefined && JSON.stringify(d.tags) !== JSON.stringify(cur.tags));

  let status = d.status ?? cur.status;
  let reviewRequired = false;
  if (!isPerson(actor) && status === "published" && (cur.status !== "published" || edited)) {
    status = "draft";
    reviewRequired = true;
  }
  // Approval stamp: kept while a published document is unchanged, renewed when a person
  // publishes or edits it, cleared whenever it is not published.
  const approve = status === "published" && isPerson(actor) && (cur.status !== "published" || edited);
  const keep = status === "published" && !approve;
  const doc = await one<{ id: string; version: number; status: string }>(
    tx,
    `UPDATE kb_documents SET title = coalesce($2, title), source_url = coalesce($3, source_url), tags = coalesce($4, tags),
       status = $5, version = version + 1, last_edited_by_kind = $8,
       approved_by = CASE WHEN $6 THEN $7::uuid WHEN $9 THEN approved_by ELSE NULL END,
       approved_at = CASE WHEN $6 THEN now() WHEN $9 THEN approved_at ELSE NULL END
     WHERE id = $1 RETURNING *`,
    [id, d.title ?? null, d.source_url ?? null, d.tags ?? null, status, approve, approve ? actor.id : null, actor.kind, keep],
  );
  let chunks: number | undefined;
  if (d.content !== undefined) {
    await tx.query("DELETE FROM kb_chunks WHERE document_id = $1", [id]);
    chunks = await writeChunks(tx, brandId, id, d.content);
  }
  await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "kb.document_updated", targetType: "kb_document", targetId: id, metadata: { version: doc!.version, chunks, status, ...(approve ? { approved: true } : {}), ...(reviewRequired ? { review_required: true } : {}) } });
  return { ...doc!, chunks, review_required: reviewRequired };
}

async function writeChunks(tx: Tx, brandId: string, documentId: string, content: string): Promise<number> {
  const parts = chunkText(content);
  for (const [i, c] of parts.entries()) {
    await tx.query("INSERT INTO kb_chunks (brand_id, document_id, ord, content) VALUES ($1,$2,$3,$4)", [brandId, documentId, i, c]);
  }
  return parts.length;
}

export async function getDocumentContent(tx: Tx, id: string): Promise<string> {
  const rows = await many<{ content: string }>(tx, "SELECT content FROM kb_chunks WHERE document_id = $1 ORDER BY ord", [id]);
  // Chunks overlap by up to CHUNK_OVERLAP characters: stitch them back without repeating text.
  let out = "";
  for (const { content } of rows) {
    if (!out) {
      out = content;
      continue;
    }
    let joined = false;
    for (let k = Math.min(content.length, CHUNK_OVERLAP + 40); k >= 8; k--) {
      if (out.endsWith(content.slice(0, k))) {
        out += content.slice(k);
        joined = true;
        break;
      }
    }
    if (!joined) out += (/\s$/.test(out) ? "" : " ") + content;
  }
  return out;
}

export interface KbHit {
  document_id: string;
  chunk_id: string;
  title: string;
  content: string;
  rank: number;
}

/**
 * Ranked search over published documents. Tries the strict websearch query first, then an
 * OR query over the individual words so conversational questions still find answers.
 */
export async function searchKb(tx: Tx, query: string, limit = 5): Promise<KbHit[]> {
  const q = query.trim().slice(0, 500);
  if (!q) return [];
  const sql = `SELECT c.document_id, c.id AS chunk_id, d.title, c.content, ts_rank(c.tsv, query) AS rank
       FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id, QUERY_EXPR AS query
      WHERE d.status = 'published' AND c.tsv @@ query
      ORDER BY rank DESC, c.ord LIMIT $2`;
  let hits = await many<KbHit>(tx, sql.replace("QUERY_EXPR", "websearch_to_tsquery('simple', $1)"), [q, limit]);
  if (hits.length === 0) {
    const words = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((w) => !STOP.has(w)).slice(0, 12);
    if (words.length) {
      hits = await many<KbHit>(tx, sql.replace("QUERY_EXPR", "to_tsquery('simple', $1)"), [words.map((w) => `${w}:*`).join(" | "), limit]);
    }
  }
  return hits.map((h) => ({ ...h, rank: Number(h.rank) }));
}

const STOP = new Set(["the", "and", "for", "you", "your", "are", "what", "how", "can", "does", "have", "with", "this", "that", "kya", "hai", "aap", "mujhe", "please", "tell"]);
