import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UnavailableAI } from "../../apps/api/src/ai/unavailable.ts";
import type { SupportAI } from "../../apps/api/src/deps.ts";
import { resetDb, startHarness, type Harness } from "./harness.ts";
import { receive, whatsappBrand } from "./worker-a-fixtures.ts";

let h: Harness;
let realAi: SupportAI;
beforeAll(async () => {
  h = await startHarness();
  realAi = h.deps.ai;
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  h.meta.calls = [];
  h.ai.replies = [];
  h.ai.inputs = [];
  h.deps.ai = realAi;
});

const FROM = "919800000001";

async function escalations(brandId: string) {
  const { rows } = await h.owner.query("SELECT reason, priority, status FROM escalations WHERE brand_id = $1 ORDER BY created_at", [brandId]);
  return rows;
}
async function convStatus(brandId: string) {
  const { rows } = await h.owner.query("SELECT status FROM conversations WHERE brand_id = $1", [brandId]);
  return rows[0]?.status;
}
function sends() {
  return h.meta.calls.filter((c) => c.method === "sendWhatsApp");
}

describe("AI support automation", () => {
  it("answers from the knowledge base and sends the reply through the policy-checked path", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.app.inject({
      method: "POST",
      url: `/v1/brands/${b.brandId}/kb/documents`,
      headers: b.auth,
      payload: { title: "Store hours", content: "Our store opens at 9am and closes at 9pm, Monday to Saturday. Sunday we are closed." },
    });
    h.ai.replies.push({ reply: "We open at 9am, Monday to Saturday.", intent: "store_hours", confidence: 0.92, needs_human: false, cited_doc_ids: [] });
    const out = await receive(h, b.pnid, FROM, "wamid.1", "What time does the store open?");
    expect(out[0]).toMatchObject({ handled: "ai_replied" });
    const input = h.ai.inputs[0] as { knowledge: { title: string }[]; history: { role: string; text: string }[]; brandName: string };
    expect(input.brandName).toBe("ACME");
    expect(input.knowledge.map((k) => k.title)).toContain("Store hours");
    expect(input.history.at(-1)).toEqual({ role: "customer", text: "What time does the store open?" });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.args[1]).toMatchObject({ to: "+919800000001", message: { type: "text", text: "We open at 9am, Monday to Saturday." } });
    const { rows } = await h.owner.query("SELECT sent_by_kind, status FROM messages WHERE direction = 'outbound'");
    expect(rows).toEqual([{ sent_by_kind: "ai", status: "sent" }]);
    const audit = await h.owner.query("SELECT 1 FROM audit_log WHERE action = 'support.ai_reply'");
    expect(audit.rowCount).toBe(1);
  });

  it("escalates refunds and legal threats before calling the model", async () => {
    const b = await whatsappBrand(h, "acme");
    await receive(h, b.pnid, FROM, "wamid.1", "I want a refund for my order");
    expect(h.ai.inputs).toHaveLength(0);
    expect(await escalations(b.brandId)).toEqual([{ reason: "payment_or_refund", priority: "high", status: "open" }]);
    expect(await convStatus(b.brandId)).toBe("pending_human");
    expect(sends()).toHaveLength(0);
  });

  it("escalates when the model is unsure, and does not send its guess", async () => {
    const b = await whatsappBrand(h, "acme");
    h.ai.replies.push({ reply: "Maybe 9?", intent: "unknown", confidence: 0.3, needs_human: false, cited_doc_ids: [] });
    await receive(h, b.pnid, FROM, "wamid.1", "Do you ship to Nepal?");
    expect(await escalations(b.brandId)).toEqual([{ reason: "low_confidence", priority: "normal", status: "open" }]);
    expect(sends()).toHaveLength(0);
  });

  it("escalates when the model flags the conversation for a human", async () => {
    const b = await whatsappBrand(h, "acme");
    h.ai.replies.push({ reply: "", intent: "other", confidence: 0.9, needs_human: true, cited_doc_ids: [] });
    await receive(h, b.pnid, FROM, "wamid.1", "Something unusual");
    expect((await escalations(b.brandId))[0].reason).toBe("model_flagged");
  });

  it("keeps one open escalation per conversation and stops auto-replies while a human owns it", async () => {
    const b = await whatsappBrand(h, "acme");
    await receive(h, b.pnid, FROM, "wamid.1", "Let me talk to a real person");
    await receive(h, b.pnid, FROM, "wamid.2", "Hello? Anyone there?");
    expect(await escalations(b.brandId)).toHaveLength(1);
    expect(h.ai.inputs).toHaveLength(0);
  });

  it("escalates with ai_unavailable when no AI credential is configured", async () => {
    const b = await whatsappBrand(h, "acme");
    h.deps.ai = new UnavailableAI();
    await receive(h, b.pnid, FROM, "wamid.1", "What are your hours?");
    expect((await escalations(b.brandId))[0].reason).toBe("ai_unavailable");
    expect(sends()).toHaveLength(0);
  });

  it("escalates with ai_unavailable when the model call throws", async () => {
    const b = await whatsappBrand(h, "acme");
    h.deps.ai = { available: true, generateSupportReply: async () => { throw new Error("529 overloaded"); } };
    await receive(h, b.pnid, FROM, "wamid.1", "What are your hours?");
    expect((await escalations(b.brandId))[0].reason).toBe("ai_unavailable");
  });

  it("escalates with policy_blocked when the AI reply cannot be sent (not a test number in sandbox)", async () => {
    const b = await whatsappBrand(h, "acme", { testRecipients: ["+919899999999"] });
    await receive(h, b.pnid, FROM, "wamid.1", "What are your hours?");
    expect((await escalations(b.brandId))[0].reason).toBe("policy_blocked");
    expect(sends()).toHaveLength(0);
  });
});

describe("consent keywords", () => {
  it("STOP records an append-only revocation and an opt-out, sends nothing, START opts back in", async () => {
    const b = await whatsappBrand(h, "acme");
    await receive(h, b.pnid, FROM, "wamid.1", "STOP");
    let c = await h.owner.query("SELECT id, opted_out_at FROM contacts WHERE brand_id = $1", [b.brandId]);
    expect(c.rows[0].opted_out_at).not.toBeNull();
    let ev = await h.owner.query("SELECT status, source FROM consent_events WHERE contact_id = $1 ORDER BY id", [c.rows[0].id]);
    expect(ev.rows).toEqual([{ status: "revoked", source: "whatsapp_keyword" }]);
    expect(h.ai.inputs).toHaveLength(0);
    expect(sends()).toHaveLength(0);

    await receive(h, b.pnid, FROM, "wamid.2", "start");
    c = await h.owner.query("SELECT id, opted_out_at FROM contacts WHERE brand_id = $1", [b.brandId]);
    expect(c.rows[0].opted_out_at).toBeNull();
    ev = await h.owner.query("SELECT status FROM consent_events WHERE contact_id = $1 ORDER BY id", [c.rows[0].id]);
    expect(ev.rows.map((r) => r.status)).toEqual(["revoked", "granted"]);
    const audit = await h.owner.query("SELECT action FROM audit_log WHERE action LIKE 'consent.%' ORDER BY created_at");
    expect(audit.rows.map((r) => r.action)).toEqual(["consent.opt_out", "consent.opt_in"]);
  });
});

describe("escalation queue and drafts", () => {
  it("lists by priority, resolves, resumes AI, and drafts a reply without sending", async () => {
    const b = await whatsappBrand(h, "acme");
    await receive(h, b.pnid, FROM, "wamid.1", "This is fraud, I will go to consumer forum");
    const list = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/escalations?status=open`, headers: b.auth })).json();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ reason: "complaint_or_legal", priority: "high" });

    h.ai.replies.push({ reply: "I am sorry for the trouble. A manager will call you today.", intent: "complaint", confidence: 0.8, needs_human: false, cited_doc_ids: [] });
    const draft = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/support/draft-reply`, headers: b.auth, payload: { conversation_id: list.items[0].conversation_id } });
    expect(draft.statusCode).toBe(200);
    expect(draft.json()).toMatchObject({ available: true, draft: "I am sorry for the trouble. A manager will call you today.", would_escalate: true, escalation_reason: "complaint_or_legal" });
    expect(sends()).toHaveLength(0);

    const resolved = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/escalations/${list.items[0].id}/resolve`, headers: b.auth, payload: { note: "Called customer", resume_ai: true } });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().status).toBe("resolved");
    expect(await convStatus(b.brandId)).toBe("open");
    const again = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/escalations/${list.items[0].id}/resolve`, headers: b.auth, payload: {} });
    expect(again.statusCode).toBe(409);
  });

  it("draft-reply reports when AI is unavailable", async () => {
    const b = await whatsappBrand(h, "acme");
    await receive(h, b.pnid, FROM, "wamid.1", "Can I speak to a manager");
    h.deps.ai = new UnavailableAI();
    const conv = await h.owner.query("SELECT id FROM conversations WHERE brand_id = $1", [b.brandId]);
    const draft = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/support/draft-reply`, headers: b.auth, payload: { conversation_id: conv.rows[0].id } });
    expect(draft.json()).toEqual({ available: false, draft: null, reason: "ai_unavailable" });
  });
});
