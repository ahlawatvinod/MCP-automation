import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphApiError } from "../../apps/api/src/integrations/meta/gateway.ts";
import { deliverMessage } from "../../apps/api/src/services/messaging.ts";
import { bearer, createUser, addMember, resetDb, startHarness, type Harness } from "./harness.ts";
import { drain, receive, whatsappBrand } from "./worker-a-fixtures.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  h.meta.calls = [];
  h.ai.replies = [];
  h.clock.now = new Date();
});

const TEST_PHONE = "+919800000001";

async function contact(h: Harness, brandId: string, auth: Record<string, string>, phone = TEST_PHONE) {
  const res = await h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/contacts`, headers: auth, payload: { phone, name: "Asha" } });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function approvedTemplate(h: Harness, brandId: string, category: "MARKETING" | "UTILITY", name = "order_update") {
  const { rows } = await h.owner.query(
    "INSERT INTO message_templates (brand_id, name, language, category, status, components) VALUES ($1,$2,'en',$3,'APPROVED','[]') RETURNING id",
    [brandId, name, category],
  );
  return rows[0].id as string;
}

async function send(h: Harness, brandId: string, auth: Record<string, string>, payload: Record<string, unknown>) {
  return h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/messages/send`, headers: auth, payload });
}

describe("outbound policy through POST /messages/send", () => {
  it("blocks a free-form message outside the 24h window (422) and records it as blocked", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", text: "hello" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("policy.outside_service_window");
    const { rows } = await h.owner.query("SELECT status FROM messages WHERE contact_id = $1", [c]);
    expect(rows).toEqual([{ status: "blocked" }]);
    const audit = await h.owner.query("SELECT action FROM audit_log WHERE action = 'message.blocked'");
    expect(audit.rowCount).toBe(1);
    expect(h.queue.jobs).toHaveLength(0);
  });

  it("sends a utility template outside the window and delivers it through the gateway", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const t = await approvedTemplate(h, b.brandId, "UTILITY");
    const res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ status: "queued", decision: { allow: true, mode: "sandbox" } });
    const [outcome] = await drain(h);
    expect(outcome).toMatchObject({ status: "sent" });
    const call = h.meta.calls.find((x) => x.method === "sendWhatsApp")!;
    expect(call.args[0]).toEqual({ accessToken: b.token });
    expect(call.args[1]).toMatchObject({ phoneNumberId: b.pnid, to: TEST_PHONE, message: { type: "template", name: "order_update", language: "en" } });
  });

  it("refuses marketing without consent, then allows it after an opt-in with evidence, up to the weekly cap", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const t = await approvedTemplate(h, b.brandId, "MARKETING", "promo");
    let res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: t });
    expect(res.json().error.code).toBe("policy.no_marketing_consent");

    const consent = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${b.brandId}/contacts/${c}/consent`,
      headers: b.auth,
      payload: { channel: "whatsapp", purpose: "marketing", status: "granted", source: "website_form", evidence: { form: "signup", wording: "Send me offers on WhatsApp" } },
    });
    expect(consent.statusCode).toBe(201);
    for (let i = 0; i < 2; i++) {
      res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: t });
      expect(res.statusCode).toBe(202);
    }
    res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: t });
    expect(res.json().error.code).toBe("policy.frequency_cap");
  });

  it("only reaches registered test numbers while in sandbox", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth, "+919811112222");
    const t = await approvedTemplate(h, b.brandId, "UTILITY");
    const res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
    expect(res.json().error.code).toBe("policy.sandbox_recipient_not_allowed");
  });

  it("refuses everything while WhatsApp is not activated for the brand", async () => {
    const b = await whatsappBrand(h, "acme", { state: "disabled" });
    const c = await contact(h, b.brandId, b.auth);
    const t = await approvedTemplate(h, b.brandId, "UTILITY");
    const res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
    expect(res.json().error.code).toBe("policy.integration_disabled");
  });

  it("re-checks policy at delivery: an opt-out after queueing stops the send", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    // A utility template survives opt-out, so use a session reply inside the window instead.
    await receive(h, b.pnid, "919800000001", "wamid.IN1", "hi");
    h.meta.calls = [];
    const res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", text: "Following up" });
    expect(res.statusCode).toBe(202);
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts/${c}/opt-out`, headers: b.auth, payload: { requested_via: "phone_call" } });
    const outcomes = await drain(h);
    expect(outcomes.at(-1)).toMatchObject({ status: "blocked" });
    expect(h.meta.calls.filter((x) => x.method === "sendWhatsApp")).toHaveLength(0);
  });

  it("records dry_run without calling Meta when OUTBOUND_TRANSPORT=dry_run", async () => {
    const h2 = await startHarness({ OUTBOUND_TRANSPORT: "dry_run" });
    try {
      const b = await whatsappBrand(h2, "dry");
      const c = await contact(h2, b.brandId, b.auth);
      const t = await approvedTemplate(h2, b.brandId, "UTILITY");
      await send(h2, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
      const [o] = await drain(h2);
      expect(o).toMatchObject({ status: "dry_run" });
      expect(h2.meta.calls).toHaveLength(0);
    } finally {
      await h2.close();
    }
  });

  it("marks a permanent Graph error as failed and rethrows a retryable one", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const t = await approvedTemplate(h, b.brandId, "UTILITY");
    const r1 = (await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).json();
    h.queue.take();
    h.meta.failNext = new GraphApiError("Rate limit hit", 429, 80007, null, "trace", true, "rate_limit");
    await expect(deliverMessage(h.deps, { brandId: b.brandId, messageId: r1.message_id })).rejects.toThrow(/Rate limit/);
    let row = await h.owner.query("SELECT status FROM messages WHERE id = $1", [r1.message_id]);
    expect(row.rows[0].status).toBe("queued");

    h.meta.failNext = new GraphApiError("Invalid parameter", 400, 100, null, "trace", false, "invalid_request");
    const o = await deliverMessage(h.deps, { brandId: b.brandId, messageId: r1.message_id });
    expect(o.status).toBe("failed");
    row = await h.owner.query("SELECT status, error FROM messages WHERE id = $1", [r1.message_id]);
    expect(row.rows[0].status).toBe("failed");
    expect(JSON.stringify(row.rows[0].error)).not.toContain(b.token);
  });

  it("does not deliver the same message twice", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const t = await approvedTemplate(h, b.brandId, "UTILITY");
    const r = (await send(h, b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).json();
    await deliverMessage(h.deps, { brandId: b.brandId, messageId: r.message_id });
    const second = await deliverMessage(h.deps, { brandId: b.brandId, messageId: r.message_id });
    expect(second.status).toBe("skipped");
    expect(h.meta.calls.filter((x) => x.method === "sendWhatsApp")).toHaveLength(1);
  });
});

describe("permissions and isolation", () => {
  it("a viewer cannot send; another brand's admin cannot read the message", async () => {
    const a = await whatsappBrand(h, "alpha");
    const b = await whatsappBrand(h, "beta");
    const c = await contact(h, a.brandId, a.auth);
    const viewer = await createUser(h, "viewer@alpha.test");
    await addMember(h, viewer.id, a.brandId, "viewer");
    const t = await approvedTemplate(h, a.brandId, "UTILITY");
    const denied = await send(h, a.brandId, bearer(viewer.token), { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
    expect(denied.statusCode).toBe(403);

    const ok = (await send(h, a.brandId, a.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).json();
    const cross = await h.app.inject({ method: "GET", url: `/v1/brands/${a.brandId}/messages/${ok.message_id}`, headers: b.auth });
    expect(cross.statusCode).toBe(403);
    // Brand B's own path with brand A's id: RLS hides it.
    const hidden = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/messages/${ok.message_id}`, headers: b.auth });
    expect(hidden.statusCode).toBe(404);
  });
});

describe("conversations", () => {
  it("shows messages and the service window, replies inside it, and hands off to a human", async () => {
    const b = await whatsappBrand(h, "acme");
    h.ai.replies.push({ reply: "We open at 9.", intent: "hours", confidence: 0.95, needs_human: false, cited_doc_ids: [] });
    await receive(h, b.pnid, "919800000001", "wamid.IN1", "When do you open?");
    const list = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/conversations?status=open`, headers: b.auth })).json();
    expect(list.items).toHaveLength(1);
    const id = list.items[0].id;
    const conv = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/conversations/${id}`, headers: b.auth })).json();
    expect(conv.window_open).toBe(true);
    expect(conv.messages.map((m: { direction: string }) => m.direction)).toEqual(["inbound", "outbound"]);

    const reply = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/conversations/${id}/reply`, headers: b.auth, payload: { text: "Anything else?" } });
    expect(reply.statusCode).toBe(202);

    const hand = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/conversations/${id}/handoff`, headers: b.auth, payload: { ai_enabled: false, assign_to: b.admin.id } });
    expect(hand.json()).toMatchObject({ status: "pending_human", ai_enabled: false, assigned_to: b.admin.id });

    // With AI off, the next inbound message gets no automatic reply.
    const before = h.ai.inputs.length;
    await receive(h, b.pnid, "919800000001", "wamid.IN2", "Thanks");
    expect(h.ai.inputs.length).toBe(before);

    h.clock.now = new Date(Date.now() + 25 * 3600_000);
    const late = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/conversations/${id}/reply`, headers: b.auth, payload: { text: "Late reply" } });
    expect(late.statusCode).toBe(422);
    expect(late.json().error.code).toBe("policy.outside_service_window");
  });
});

describe("WhatsApp media messages (image, video, document)", () => {
  it("sends media inside the 24h window, blocks it outside, and requires https links", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = await contact(h, b.brandId, b.auth);
    const media = { type: "document", link: "https://example.com/invoice.pdf", filename: "invoice.pdf" };
    // Outside the customer service window: a media message is a session message, so it is blocked.
    let res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", media, text: "Your invoice" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("policy.outside_service_window");
    // Not https: refused before any policy check.
    res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", media: { type: "image", link: "http://example.com/a.jpg" } });
    expect(res.statusCode).toBe(400);
    // Customer wrote within 24h: allowed and delivered with the caption and filename.
    await h.owner.query("UPDATE contacts SET last_inbound_at = now() - interval '1 hour' WHERE id = $1", [c]);
    res = await send(h, b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", media, text: "Your invoice" });
    expect(res.statusCode).toBe(202);
    const row = await h.owner.query("SELECT kind, body FROM messages WHERE id = $1", [res.json().message_id]);
    expect(row.rows[0]).toEqual({ kind: "document", body: { media: { type: "document", link: media.link, filename: "invoice.pdf" }, caption: "Your invoice" } });
    const [outcome] = await drain(h);
    expect(outcome).toMatchObject({ status: "sent" });
    const call = h.meta.calls.find((x) => x.method === "sendWhatsApp")!;
    expect(call.args[1]).toMatchObject({ message: { type: "document", link: media.link, caption: "Your invoice", filename: "invoice.pdf" } });
  });
});
