import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chunkText, getDocumentContent } from "../../apps/api/src/services/kb.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { whatsappBrand } from "./worker-a-fixtures.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
});

const LONG = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: shipping to zone ${i} takes ${i % 7} days and costs ${i * 10} rupees.`).join("\n\n");

describe("chunking", () => {
  it("splits long text with overlap and reassembles it without loss", () => {
    const chunks = chunkText(LONG);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.length <= 800)).toBe(true);
    for (let i = 0; i < 40; i++) expect(chunks.some((c) => c.includes(`Paragraph ${i}:`))).toBe(true);
  });
  it("keeps short text in one chunk", () => {
    expect(chunkText("  Hello   world ")).toEqual(["Hello world"]);
    expect(chunkText("")).toEqual([]);
  });
});

describe("knowledge base API", () => {
  it("creates, reads back, searches, versions and deletes documents", async () => {
    const b = await whatsappBrand(h, "acme");
    const url = `/v1/brands/${b.brandId}/kb/documents`;
    const created = await h.app.inject({ method: "POST", url, headers: b.auth, payload: { title: "Shipping", content: LONG, tags: ["shipping"] } });
    expect(created.statusCode).toBe(201);
    const doc = created.json();
    expect(doc.chunks).toBeGreaterThan(3);
    expect(doc.version).toBe(1);

    const got = (await h.app.inject({ method: "GET", url: `${url}/${doc.id}`, headers: b.auth })).json();
    expect(got.content.replace(/\s+/g, " ")).toBe(LONG.replace(/\s+/g, " "));

    await h.app.inject({ method: "POST", url, headers: b.auth, payload: { title: "Returns", content: "Returns are accepted within 7 days with the original receipt." } });
    const search = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/kb/search?q=${encodeURIComponent("how many days for returns?")}`, headers: b.auth })).json();
    expect(search.items[0]).toMatchObject({ title: "Returns" });
    expect(search.items[0].rank).toBeGreaterThan(0);

    const put = await h.app.inject({ method: "PUT", url: `${url}/${doc.id}`, headers: b.auth, payload: { content: "Shipping is free above 500 rupees." } });
    expect(put.json()).toMatchObject({ version: 2, chunks: 1 });
    const after = await h.deps.db.brand(b.brandId, (tx) => getDocumentContent(tx, doc.id));
    expect(after).toBe("Shipping is free above 500 rupees.");

    const list = (await h.app.inject({ method: "GET", url: `${url}?tag=shipping`, headers: b.auth })).json();
    expect(list.items).toHaveLength(1);

    const del = await h.app.inject({ method: "DELETE", url: `${url}/${doc.id}`, headers: b.auth });
    expect(del.statusCode).toBe(204);
    const chunks = await h.owner.query("SELECT count(*)::int AS n FROM kb_chunks WHERE document_id = $1", [doc.id]);
    expect(chunks.rows[0].n).toBe(0);
    const audit = await h.owner.query("SELECT action FROM audit_log WHERE action LIKE 'kb.%' ORDER BY created_at");
    expect(audit.rows.map((r) => r.action)).toEqual(["kb.document_created", "kb.document_created", "kb.document_updated", "kb.document_deleted"]);
  });

  it("searches only published documents", async () => {
    const b = await whatsappBrand(h, "acme");
    const url = `/v1/brands/${b.brandId}/kb/documents`;
    await h.app.inject({ method: "POST", url, headers: b.auth, payload: { title: "Secret draft", content: "Upcoming diwali discount is 40 percent.", status: "draft" } });
    const res = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/kb/search?q=diwali`, headers: b.auth })).json();
    expect(res.items).toHaveLength(0);
  });

  it("isolates knowledge between brands and enforces kb permissions", async () => {
    const a = await whatsappBrand(h, "alpha");
    const b = await whatsappBrand(h, "beta");
    await h.app.inject({ method: "POST", url: `/v1/brands/${a.brandId}/kb/documents`, headers: a.auth, payload: { title: "Alpha only", content: "Alpha warranty is 2 years." } });
    const res = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/kb/search?q=warranty`, headers: b.auth })).json();
    expect(res.items).toHaveLength(0);
    const cross = await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/kb/search?q=warranty`, headers: b.auth });
    expect(cross.statusCode).toBe(403);

    const viewer = await createUser(h, "viewer@alpha.test");
    await addMember(h, viewer.id, a.brandId, "viewer");
    const denied = await h.app.inject({ method: "POST", url: `/v1/brands/${a.brandId}/kb/documents`, headers: bearer(viewer.token), payload: { title: "x", content: "y" } });
    expect(denied.statusCode).toBe(403);
    const read = await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/kb/search?q=warranty`, headers: bearer(viewer.token) });
    expect(read.json().items).toHaveLength(1);
  });

  it("validates input", async () => {
    const b = await whatsappBrand(h, "acme");
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/kb/documents`, headers: b.auth, payload: { title: "", content: "x" } });
    expect(res.statusCode).toBe(400);
  });
});
