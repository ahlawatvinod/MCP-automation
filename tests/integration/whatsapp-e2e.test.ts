import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphApiError } from "../../apps/api/src/integrations/meta/gateway.ts";
import { processWebhookEvent } from "../../apps/api/src/services/inbound.ts";
import { makeProcessors, RetryLater } from "../../apps/worker/src/processors.ts";
import { BrandRateLimiter, MemoryCounterStore } from "../../apps/worker/src/rate-limit.ts";
import { addMember, bearer, createUser, resetDb, startHarness, type Harness } from "./harness.ts";
import { postWebhook, whatsappBrand } from "./worker-a-fixtures.ts";

/**
 * Phase 17: WhatsApp end to end through signed webhooks, the policy-checked send path, the
 * worker processors and the fake Meta gateway. Nothing leaves the process.
 */
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

// Each test starts at the real time (whole seconds): webhook received_at and outbound created_at use the database clock.
let T0 = new Date();
const TEST_NUMBER = "+919800000001";
const FROM = "919800000001";
const sec = (d: Date) => String(Math.floor(d.getTime() / 1000));
const later = (ms: number) => new Date(h.clock.now.getTime() + ms);

beforeEach(async () => {
  await resetDb(h.owner);
  h.queue.take();
  h.meta.calls = [];
  h.meta.failNext = null;
  h.ai.replies = [];
  h.ai.inputs = [];
  T0 = new Date(Math.floor(Date.now() / 1000) * 1000);
  h.clock.now = new Date(T0);
});

// --- payload builders (Meta Cloud API shapes) ----------------------------------------------------

let seq = 0;
function inbound(pnid: string, message: Record<string, unknown>, opts: { from?: string; at?: Date; name?: string } = {}) {
  const from = opts.from ?? FROM;
  const id = (message.id as string | undefined) ?? `wamid.in${++seq}`;
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550000000", phone_number_id: pnid },
              contacts: [{ wa_id: from, profile: { name: opts.name ?? "Asha" } }],
              messages: [{ from, timestamp: sec(opts.at ?? h.clock.now), ...message, id }],
            },
          },
        ],
      },
    ],
  };
}
const text = (pnid: string, body: string, opts: { from?: string; at?: Date; id?: string } = {}) =>
  inbound(pnid, { type: "text", text: { body }, ...(opts.id ? { id: opts.id } : {}) }, opts);

function status(pnid: string, s: Record<string, unknown>) {
  return { object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: pnid }, statuses: [s] } }] }] };
}

function templateEvent(wabaId: string, field: string, value: Record<string, unknown>, at: Date = h.clock.now) {
  return { object: "whatsapp_business_account", entry: [{ id: wabaId, time: Math.floor(at.getTime() / 1000), changes: [{ field, value }] }] };
}

// --- helpers ---------------------------------------------------------------------------------------

function processors(limiter = new BrandRateLimiter(new MemoryCounterStore(), 1000)) {
  return makeProcessors(h.deps, limiter);
}

/** Runs queued jobs the way the worker does (webhooks, outbound, campaigns). */
async function run(p = processors()) {
  const out: unknown[] = [];
  for (let round = 0; round < 6; round++) {
    const jobs = h.queue.take();
    if (!jobs.length) break;
    for (const j of jobs) {
      if (j.queue === "webhooks" || j.queue === "outbound" || j.queue === "campaigns") out.push(await p[j.queue]({ name: j.name, data: j.data }));
    }
  }
  return out;
}

/** Posts a signed webhook, runs the resulting jobs, then moves the clock on by a second. */
async function deliver(body: unknown) {
  const res = await postWebhook(h, body);
  expect(res.statusCode).toBe(200);
  const outcomes = await run();
  h.clock.now = later(1000);
  return { res: res.json(), outcomes };
}

const sends = () => h.meta.calls.filter((c) => c.method === "sendWhatsApp");

async function send(brandId: string, auth: Record<string, string>, payload: Record<string, unknown>) {
  return h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/messages/send`, headers: auth, payload });
}

async function template(brandId: string, t: { name: string; category: string; status?: string; metaId?: string }) {
  const { rows } = await h.owner.query(
    "INSERT INTO message_templates (brand_id, name, language, category, status, components, meta_template_id) VALUES ($1,$2,'en',$3,$4,'[]',$5) RETURNING id",
    [brandId, t.name, t.category, t.status ?? "APPROVED", t.metaId ?? null],
  );
  return rows[0].id as string;
}

async function contactId(brandId: string, phone = TEST_NUMBER) {
  const { rows } = await h.owner.query("SELECT id FROM contacts WHERE brand_id = $1 AND phone_e164 = $2", [brandId, phone]);
  return rows[0]?.id as string;
}

async function events(brandId: string, name: string) {
  const { rows } = await h.owner.query("SELECT payload FROM engine_events WHERE brand_id = $1 AND name = $2 ORDER BY id", [brandId, name]);
  return rows.map((r) => r.payload);
}

async function grantConsent(brandId: string, auth: Record<string, string>, contact: string) {
  const r = await h.app.inject({
    method: "POST",
    url: `/v1/brands/${brandId}/contacts/${contact}/consent`,
    headers: auth,
    payload: { channel: "whatsapp", purpose: "marketing", status: "granted", source: "website_form", evidence: { form: "signup", wording: "Send me offers on WhatsApp" } },
  });
  expect(r.statusCode).toBe(201);
}

async function approver(brandId: string, email: string) {
  const u = await createUser(h, email);
  await addMember(h, u.id, brandId, "approver");
  return u;
}

// --- 1. The customer journey -------------------------------------------------------------------------

describe("WhatsApp customer journey", () => {
  it("reply in window, out-of-order statuses, STOP, service reply after STOP, START, template outside the window, 131047 and 131026", async () => {
    const b = await whatsappBrand(h, "mikxx");

    // Customer writes; the AI answers inside the 24h window through the policy-checked path.
    const first = text(b.pnid, "What are your hours?", { at: later(-60_000), id: "wamid.IN1" });
    const { outcomes } = await deliver(first);
    expect(outcomes[0]).toMatchObject({ handled: "ai_replied" });
    expect(outcomes[1]).toMatchObject({ status: "sent" });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.args[1]).toMatchObject({ phoneNumberId: b.pnid, to: TEST_NUMBER, message: { type: "text" } });
    const out = (await h.owner.query("SELECT id, wa_message_id FROM messages WHERE direction = 'outbound'")).rows[0];

    // Duplicate delivery of the same webhook: acknowledged, not processed again.
    const dup = await postWebhook(h, first);
    expect(dup.json()).toMatchObject({ duplicates: 1, queued: 0 });
    expect(h.ai.inputs).toHaveLength(1);

    // Statuses arrive out of order: read, delivered, sent. The message never moves backwards.
    const pricing = { billable: true, pricing_model: "PMP", category: "service" };
    const conversation = { id: "conv-1", origin: { type: "service" }, expiration_timestamp: sec(later(86_400_000)) };
    const readAt = later(30_000);
    await deliver(status(b.pnid, { id: out.wa_message_id, status: "read", timestamp: sec(readAt), recipient_id: FROM }));
    const late = await deliver(status(b.pnid, { id: out.wa_message_id, status: "delivered", timestamp: sec(later(20_000)), recipient_id: FROM, pricing, conversation }));
    expect(late.outcomes[0]).toMatchObject({ handled: "status_delivered_stale" });
    await deliver(status(b.pnid, { id: out.wa_message_id, status: "sent", timestamp: sec(later(10_000)), recipient_id: FROM }));
    let row = (await h.owner.query("SELECT status, status_at, delivery FROM messages WHERE id = $1", [out.id])).rows[0];
    expect(row.status).toBe("read");
    expect(row.status_at.getTime()).toBe(Math.floor(readAt.getTime() / 1000) * 1000);
    expect(row.delivery).toMatchObject({ pricing, conversation: { origin: { type: "service" } } });

    // STOP: append-only revocation, global opt-out, nothing sent back.
    h.clock.now = later(120_000);
    const stop = await deliver(text(b.pnid, "STOP"));
    expect(stop.outcomes[0]).toMatchObject({ handled: "consent_opt_out" });
    expect(sends()).toHaveLength(1);
    const c = await contactId(b.brandId);
    expect((await h.owner.query("SELECT opted_out_at FROM contacts WHERE id = $1", [c])).rows[0].opted_out_at).not.toBeNull();

    // After STOP nothing business-initiated goes out: marketing or utility, template or not.
    const promo = await template(b.brandId, { name: "diwali_offer", category: "MARKETING" });
    const utility = await template(b.brandId, { name: "order_update", category: "UTILITY" });
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: promo })).json().error.code).toBe("policy.opted_out");
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: utility })).json().error.code).toBe("policy.opted_out");
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "session", purpose: "support", text: "We miss you" })).json().error.code).toBe("policy.opted_out");

    // The customer writes again with a question: a service reply to that message is allowed.
    h.clock.now = later(60_000);
    const asked = await deliver(text(b.pnid, "Where is my order?"));
    expect(asked.outcomes[0]).toMatchObject({ handled: "ai_replied" });
    expect(sends()).toHaveLength(2);
    // ...but still no templates and no marketing.
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: utility })).json().error.code).toBe("policy.opted_out");

    // START opts back in (evidence kept), marketing still needs the weekly cap and an approved template.
    h.clock.now = later(60_000);
    const start = await deliver(text(b.pnid, "START"));
    expect(start.outcomes[0]).toMatchObject({ handled: "consent_opt_in" });
    const consent = await h.owner.query("SELECT status, source, evidence FROM consent_events WHERE contact_id = $1 ORDER BY id", [c]);
    expect(consent.rows.map((r) => r.status)).toEqual(["revoked", "granted"]);
    expect(consent.rows[1].evidence).toMatchObject({ text: "START" });

    // 25 hours later the window is closed: free-form is refused, a template is needed.
    h.clock.now = later(25 * 3600_000);
    const conv = (await h.owner.query("SELECT id FROM conversations WHERE contact_id = $1", [c])).rows[0].id;
    const lateReply = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/conversations/${conv}/reply`, headers: b.auth, payload: { text: "Following up" } });
    expect(lateReply.json().error.code).toBe("policy.outside_service_window");

    // A new template goes to Meta only after a second person approves; PENDING cannot be sent.
    const created = await h.app.inject({
      method: "POST",
      url: `/v1/brands/${b.brandId}/templates`,
      headers: b.auth,
      payload: { name: "delivery_update", language: "en", category: "UTILITY", components: [{ type: "BODY", text: "Your order {{1}} is on its way" }] },
    });
    const tid = created.json().id;
    const sub = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/templates/${tid}/submit`, headers: b.auth, payload: {} });
    const appr = await approver(b.brandId, "approver@mikxx.test");
    const decided = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/approvals/${sub.json().approval.id}/decision`, headers: bearer(appr.token), payload: { decision: "approve" } });
    expect(decided.json().status).toBe("executed");
    const metaId = (await h.owner.query("SELECT meta_template_id, status FROM message_templates WHERE id = $1", [tid])).rows[0];
    expect(metaId.status).toBe("PENDING");
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: tid })).json().error.code).toBe("policy.template_not_approved");

    // Meta approves: the message_template_status_update webhook (routed by WABA id) makes it usable.
    const approved = await deliver(templateEvent(b.wabaId, "message_template_status_update", { event: "APPROVED", message_template_id: metaId.meta_template_id, message_template_name: "delivery_update", message_template_language: "en", reason: "NONE" }));
    expect(approved.outcomes[0]).toMatchObject({ handled: "template_approved" });
    expect(await events(b.brandId, "template.status_changed")).toEqual([{ template_id: tid, status: "APPROVED", previous: "PENDING", reason: "NONE" }]);
    const tsend = await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: tid, components: [{ type: "body", parameters: [{ type: "text", text: "A-1" }] }] });
    expect(tsend.statusCode).toBe(202);
    await run();
    expect(sends().at(-1)!.args[1]).toMatchObject({ message: { type: "template", name: "delivery_update" } });
    const tmsg = (await h.owner.query("SELECT id, wa_message_id, status FROM messages WHERE id = $1", [tsend.json().message_id])).rows[0];
    expect(tmsg.status).toBe("sent");

    // Meta later reports the template message undeliverable (131026): failed with the code and title.
    await deliver(status(b.pnid, { id: tmsg.wa_message_id, status: "failed", timestamp: sec(h.clock.now), errors: [{ code: 131026, title: "Message undeliverable", error_data: { details: "Receiver incapable" } }] }));
    row = (await h.owner.query("SELECT status, error FROM messages WHERE id = $1", [tmsg.id])).rows[0];
    expect(row.status).toBe("failed");
    expect(row.error).toMatchObject({ code: 131026, title: "Message undeliverable", reason: "undeliverable" });

    // The customer writes; our window says open but Meta answers 131047 (re-engagement needed).
    h.clock.now = later(60_000);
    await postWebhook(h, text(b.pnid, "Can I get my invoice?"));
    h.meta.failNext = new GraphApiError("Re-engagement message", 400, 131047, null, "trace", false, "policy");
    const outs = await run();
    expect(outs.at(-1)).toMatchObject({ status: "failed" });
    const failed = (await h.owner.query("SELECT error FROM messages WHERE direction = 'outbound' AND status = 'failed' ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect(failed.error).toMatchObject({ code: 131047, reason: "reengagement_required", needs_template: true });
    const fe = await events(b.brandId, "message.failed");
    expect(fe).toHaveLength(2);
    expect(fe[1].errors[0]).toMatchObject({ code: 131047, needs_template: true });

    // Status summary reflects all of it, without secrets or full numbers.
    const st = await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/whatsapp/status`, headers: b.auth });
    expect(st.statusCode).toBe(200);
    const s = st.json();
    expect(s.integration.activation_state).toBe("sandbox");
    expect(s.phone_numbers[0]).toMatchObject({ phone_number_id: b.pnid, test_recipients: ["+91••••••0001"] });
    expect(s.recent_failures.map((f: { code: string }) => f.code).sort()).toEqual(["131026", "131047"]);
    expect(s.recent_failures.find((f: { code: string }) => f.code === "131047").needs_template).toBe(true);
    expect(s.templates.by_status).toMatchObject({ APPROVED: 3 });
    expect(s.consent).toMatchObject({ opted_out: 0, marketing_granted: 1 });
    expect(st.body).not.toContain(b.token);
    expect(st.body).not.toContain(TEST_NUMBER);
  });
});

// --- 2. Inbound message types --------------------------------------------------------------------------

describe("inbound message handling", () => {
  it("stores reactions without a reply, routes media and unsupported types to a person, answers button replies", async () => {
    const b = await whatsappBrand(h, "acme");
    await deliver(text(b.pnid, "Hello", { id: "wamid.T1" }));
    expect(h.ai.inputs).toHaveLength(1);

    const reaction = await deliver(inbound(b.pnid, { type: "reaction", reaction: { message_id: "wamid.T1", emoji: "👍" } }));
    expect(reaction.outcomes[0]).toMatchObject({ handled: "reaction_recorded" });
    const system = await deliver(inbound(b.pnid, { type: "system", system: { body: "User changed number", type: "user_changed_number" } }));
    expect(system.outcomes[0]).toMatchObject({ handled: "system_recorded" });
    expect((await h.owner.query("SELECT count(*)::int AS n FROM escalations")).rows[0].n).toBe(0);
    expect(sends()).toHaveLength(1);

    const button = await deliver(inbound(b.pnid, { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "track", title: "Track my order" } } }));
    expect(button.outcomes[0]).toMatchObject({ handled: "ai_replied" });
    const lastInput = h.ai.inputs.at(-1) as { history: { role: string; text: string }[] };
    expect(lastInput.history).toContainEqual({ role: "customer", text: "Track my order" });

    const list = await deliver(inbound(b.pnid, { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "sz", title: "Size guide" } } }));
    expect(list.outcomes[0]).toMatchObject({ handled: "ai_replied" });

    const unsupported = await deliver(inbound(b.pnid, { type: "unsupported", errors: [{ code: 131051, title: "Message type unknown" }] }));
    expect(unsupported.outcomes[0]).toMatchObject({ handled: "message_media" });
    const esc = (await h.owner.query("SELECT reason, details FROM escalations")).rows;
    expect(esc).toHaveLength(1);
    expect(esc[0].details).toMatchObject({ type: "unsupported" });

    // While the person owns it, an image is stored and waits for them (one open escalation).
    const image = await deliver(inbound(b.pnid, { type: "image", image: { id: "media-1", mime_type: "image/jpeg" } }));
    expect(image.outcomes[0]).toMatchObject({ handled: "message_for_human" });
    const kinds = (await h.owner.query("SELECT kind FROM messages WHERE direction = 'inbound' ORDER BY created_at, id")).rows.map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(["text", "reaction", "interactive", "image"]));
    expect((await h.owner.query("SELECT count(*)::int AS n FROM escalations")).rows[0].n).toBe(1);
  });

  it("keeps the click-to-WhatsApp ad referral on the contact and in the message.inbound event", async () => {
    const b = await whatsappBrand(h, "acme");
    const referral = { source_url: "https://fb.me/x", source_id: "ad-123", source_type: "ad", headline: "Winter sale", ctwa_clid: "clid-1" };
    await deliver(inbound(b.pnid, { type: "text", text: { body: "Is this still available?" }, referral }));
    await deliver(inbound(b.pnid, { type: "text", text: { body: "And in blue?" }, referral: { ...referral, source_id: "ad-999" } }));
    const attrs = (await h.owner.query("SELECT attributes, source FROM contacts")).rows[0];
    expect(attrs.attributes.first_referral).toMatchObject({ source_id: "ad-123", ctwa_clid: "clid-1" });
    const ev = await events(b.brandId, "message.inbound");
    expect(ev[0].referral).toMatchObject({ source_id: "ad-123" });
  });

  it("handles out-of-order delivery: the window and conversation clock never move backwards; a late STOP does not override a newer START", async () => {
    const b = await whatsappBrand(h, "acme");
    const t1 = later(-10 * 60_000);
    const t2 = later(-5 * 60_000);
    await deliver(text(b.pnid, "second", { at: t2 }));
    await deliver(text(b.pnid, "first", { at: t1 }));
    const c = (await h.owner.query("SELECT id, last_inbound_at FROM contacts")).rows[0];
    expect(c.last_inbound_at.getTime()).toBe(Math.floor(t2.getTime() / 1000) * 1000);
    const conv = (await h.owner.query("SELECT last_message_at FROM conversations")).rows[0];
    expect(conv.last_message_at.getTime()).toBeGreaterThanOrEqual(Math.floor(t2.getTime() / 1000) * 1000);

    // START (sent later) is processed before STOP (sent earlier): the customer's last word wins.
    await deliver(text(b.pnid, "START", { at: later(-60_000) }));
    await deliver(text(b.pnid, "STOP", { at: later(-120_000) }));
    const after = (await h.owner.query("SELECT opted_out_at FROM contacts WHERE id = $1", [c.id])).rows[0];
    expect(after.opted_out_at).toBeNull();
    const current = (await h.owner.query("SELECT status FROM contact_consent_current WHERE contact_id = $1", [c.id])).rows[0];
    expect(current.status).toBe("granted");
    const ev = (await h.owner.query("SELECT status, evidence FROM consent_events WHERE contact_id = $1 ORDER BY id", [c.id])).rows;
    expect(ev.map((e) => [e.status, e.evidence.superseded])).toEqual([["granted", false], ["revoked", true]]);
  });

  it("recognises brand-configured opt-out keywords from the consent policy", async () => {
    const b = await whatsappBrand(h, "acme");
    await h.owner.query(`UPDATE brands SET settings = settings || '{"consent": {"current": {"opt_out_keywords": ["nahi chahiye"]}, "extra_opt_in_keywords": ["haan bhejo"]}}' WHERE id = $1`, [b.brandId]);
    const r = await deliver(text(b.pnid, "Nahi chahiye!"));
    expect(r.outcomes[0]).toMatchObject({ handled: "consent_opt_out" });
    const r2 = await deliver(text(b.pnid, "haan bhejo"));
    expect(r2.outcomes[0]).toMatchObject({ handled: "consent_opt_in" });
    expect(sends()).toHaveLength(0);
  });

  it("stores events for an unknown phone number id without processing them", async () => {
    const res = await postWebhook(h, text("pnid-nobody", "hello"));
    expect(res.json()).toMatchObject({ received: 1, queued: 0 });
    const { rows } = await h.owner.query("SELECT brand_id, error, processed_at IS NOT NULL AS done FROM webhook_events");
    expect(rows).toEqual([{ brand_id: null, error: "unknown_channel", done: true }]);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM messages")).rows[0].n).toBe(0);
  });
});

// --- 3. Human escalation ------------------------------------------------------------------------------

describe("human escalation", () => {
  it("refund request goes to a person, the AI stays quiet while they own it, resolving hands back", async () => {
    const b = await whatsappBrand(h, "acme");
    const r = await deliver(text(b.pnid, "I want a refund for order 55"));
    expect(r.outcomes[0]).toMatchObject({ handled: "escalated_payment_or_refund" });
    expect(h.ai.inputs).toHaveLength(0);
    const conv = (await h.owner.query("SELECT id, status FROM conversations")).rows[0];
    expect(conv.status).toBe("pending_human");
    const esc = await events(b.brandId, "conversation.escalated");
    expect(esc[0]).toMatchObject({ conversation_id: conv.id, reason: "payment_or_refund", priority: "high" });

    const waiting = await deliver(text(b.pnid, "Hello??"));
    expect(waiting.outcomes[0]).toMatchObject({ handled: "message_for_human" });
    expect(h.ai.inputs).toHaveLength(0);
    expect(sends()).toHaveLength(0);

    // The agent replies inside the window, then resolves and hands back to the AI.
    const agentReply = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/conversations/${conv.id}/reply`, headers: b.auth, payload: { text: "Refund started, 3-5 days." } });
    expect(agentReply.statusCode).toBe(202);
    await run();
    const escId = (await h.owner.query("SELECT id FROM escalations")).rows[0].id;
    const res = await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/escalations/${escId}/resolve`, headers: b.auth, payload: { note: "Refunded", resume_ai: true } });
    expect(res.statusCode).toBe(200);
    expect(await events(b.brandId, "escalation.resolved")).toHaveLength(1);

    const next = await deliver(text(b.pnid, "Thanks! What time do you close?"));
    expect(next.outcomes[0]).toMatchObject({ handled: "ai_replied" });
  });

  it("a low-confidence answer is not sent; the conversation waits for a person", async () => {
    const b = await whatsappBrand(h, "acme");
    h.ai.replies.push({ reply: "Maybe Tuesday?", intent: "delivery", confidence: 0.2, needs_human: false, cited_doc_ids: [] });
    const r = await deliver(text(b.pnid, "When will it arrive?"));
    expect(r.outcomes[0]).toMatchObject({ handled: "escalated_low_confidence" });
    expect(sends()).toHaveLength(0);
  });
});

// --- 4. Templates -----------------------------------------------------------------------------------

describe("template webhooks", () => {
  it("pause stops campaigns, recategorisation to MARKETING changes the consent rules, quality and flags are kept, stale and unknown events are ignored", async () => {
    const b = await whatsappBrand(h, "acme");
    const t = await template(b.brandId, { name: "restock", category: "UTILITY", metaId: "9001" });
    const promo = await template(b.brandId, { name: "promo", category: "MARKETING", metaId: "9002" });
    const { rows } = await h.owner.query("INSERT INTO campaigns (brand_id, name, template_id, status, created_by) VALUES ($1,'Winter',$2,'running','test') RETURNING id", [b.brandId, promo]);

    const paused = await deliver(templateEvent(b.wabaId, "message_template_status_update", { event: "PAUSED", message_template_id: 9002, message_template_name: "promo", message_template_language: "en", reason: "LOW_QUALITY" }));
    expect(paused.outcomes[0]).toMatchObject({ handled: "template_paused" });
    expect((await h.owner.query("SELECT status FROM campaigns WHERE id = $1", [rows[0].id])).rows[0].status).toBe("paused");
    expect((await h.owner.query("SELECT 1 FROM audit_log WHERE action = 'campaign.paused' AND target_id = $1", [rows[0].id])).rowCount).toBe(1);

    // Meta moves the utility template to MARKETING: a transactional send is now refused.
    await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: TEST_NUMBER } });
    const c = await contactId(b.brandId);
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).statusCode).toBe(202);
    await deliver(templateEvent(b.wabaId, "template_category_update", { message_template_id: 9001, message_template_name: "restock", message_template_language: "en", previous_category: "UTILITY", new_category: "MARKETING" }));
    expect((await h.owner.query("SELECT category FROM message_templates WHERE id = $1", [t])).rows[0].category).toBe("MARKETING");
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).json().error.code).toBe("policy.no_marketing_consent");
    await grantConsent(b.brandId, b.auth, c);
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t })).json().error.code).toBe("policy.template_category_mismatch");
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: t })).statusCode).toBe(202);

    await deliver(templateEvent(b.wabaId, "message_template_quality_update", { message_template_id: 9001, message_template_name: "restock", message_template_language: "en", previous_quality_score: "GREEN", new_quality_score: "YELLOW" }));
    await deliver(templateEvent(b.wabaId, "message_template_status_update", { event: "FLAGGED", message_template_id: 9002, message_template_name: "promo", message_template_language: "en" }));
    const q = (await h.owner.query("SELECT name, status, quality_rating FROM message_templates ORDER BY name")).rows;
    expect(q).toEqual([{ name: "promo", status: "PAUSED", quality_rating: "FLAGGED" }, { name: "restock", status: "APPROVED", quality_rating: "YELLOW" }]);

    // REINSTATED makes it usable again; an older event delivered late is ignored.
    await deliver(templateEvent(b.wabaId, "message_template_status_update", { event: "REINSTATED", message_template_id: 9002, message_template_name: "promo", message_template_language: "en" }));
    const stale = await deliver(templateEvent(b.wabaId, "message_template_status_update", { event: "DISABLED", message_template_id: 9002, message_template_name: "promo", message_template_language: "en" }, later(-3600_000)));
    expect(stale.outcomes[0]).toMatchObject({ handled: "template_stale" });
    expect((await h.owner.query("SELECT status FROM message_templates WHERE id = $1", [promo])).rows[0].status).toBe("APPROVED");

    // Unknown WABA: stored, not processed.
    const unknown = await postWebhook(h, templateEvent("waba-nobody", "message_template_status_update", { event: "APPROVED", message_template_id: 1 }));
    expect(unknown.json()).toMatchObject({ queued: 0 });
  });
});

// --- 5. Outgoing controls -----------------------------------------------------------------------------

describe("outgoing controls", () => {
  it("sandbox allowlist, platform pause (at request and at delivery) and the brand's weekly marketing cap", async () => {
    const b = await whatsappBrand(h, "acme");
    const other = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: "+919811112222" } })).json().id;
    const utility = await template(b.brandId, { name: "order_update", category: "UTILITY" });
    expect((await send(b.brandId, b.auth, { contact_id: other, kind: "template", purpose: "transactional", template_id: utility })).json().error.code).toBe("policy.sandbox_recipient_not_allowed");

    const c = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: TEST_NUMBER } })).json().id;
    const queued = await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: utility });
    expect(queued.statusCode).toBe(202);
    await h.owner.query("UPDATE platform_settings SET value = 'true' WHERE key = 'outbound_paused'");
    expect((await run()).at(-1)).toMatchObject({ status: "blocked", error: "platform_paused" });
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: utility })).json().error.code).toBe("policy.platform_paused");
    expect(sends()).toHaveLength(0);
    await h.owner.query("UPDATE platform_settings SET value = 'false' WHERE key = 'outbound_paused'");

    // Weekly marketing cap from the brand's consent settings (lower than the platform's 2).
    await h.owner.query(`UPDATE brands SET settings = settings || '{"consent": {"marketing_frequency_cap_per_week": 1}}' WHERE id = $1`, [b.brandId]);
    await grantConsent(b.brandId, b.auth, c);
    const promo = await template(b.brandId, { name: "promo", category: "MARKETING" });
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: promo })).statusCode).toBe(202);
    expect((await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "marketing", template_id: promo })).json().error.code).toBe("policy.frequency_cap");
  });

  it("backs off on Meta's pair rate limit (131056) with growing delays and gives up after the attempt budget", async () => {
    const b = await whatsappBrand(h, "acme");
    const c = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone: TEST_NUMBER } })).json().id;
    const utility = await template(b.brandId, { name: "order_update", category: "UTILITY" });
    const r = (await send(b.brandId, b.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: utility })).json();
    const job = h.queue.take("outbound")[0]!;
    const p = processors();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.meta.failNext = new GraphApiError("Pair rate limit hit", 400, 131056, null, "t", false, "invalid_request");
      const e = await p.outbound({ name: job.name, data: job.data }).catch((x) => x);
      expect(e).toBeInstanceOf(RetryLater);
      delays.push((e as RetryLater).delayMs);
      const m = (await h.owner.query("SELECT status, error FROM messages WHERE id = $1", [r.message_id])).rows[0];
      expect(m).toMatchObject({ status: "queued", error: { attempts: i + 1, reason: "pair_rate_limit", code: 131056 } });
    }
    expect(delays).toEqual([10_000, 20_000, 40_000, 80_000]);
    h.meta.failNext = new GraphApiError("Pair rate limit hit", 400, 131056, null, "t", false, "invalid_request");
    expect(await p.outbound({ name: job.name, data: job.data })).toMatchObject({ status: "failed" });
    const m = (await h.owner.query("SELECT status, error FROM messages WHERE id = $1", [r.message_id])).rows[0];
    expect(m).toMatchObject({ status: "failed", error: { gave_up: true, attempts: 5 } });
    expect(sends()).toHaveLength(5);
  });

  it("a throughput limit (130429) holds the brand's whole lane, not other brands", async () => {
    const a = await whatsappBrand(h, "alpha");
    const b = await whatsappBrand(h, "beta");
    const ids: Record<string, string[]> = {};
    for (const x of [a, a, b]) {
      const c = (await contactId(x.brandId)) ?? (await h.app.inject({ method: "POST", url: `/v1/brands/${x.brandId}/contacts`, headers: x.auth, payload: { phone: TEST_NUMBER } })).json().id;
      const t = (await h.owner.query("SELECT id FROM message_templates WHERE brand_id = $1", [x.brandId])).rows[0]?.id ?? (await template(x.brandId, { name: "order_update", category: "UTILITY" }));
      await send(x.brandId, x.auth, { contact_id: c, kind: "template", purpose: "transactional", template_id: t });
      (ids[x.brandId] ??= []).push("x");
    }
    const jobs = h.queue.take("outbound");
    let now = T0.getTime();
    const limiter = new BrandRateLimiter(new MemoryCounterStore(() => now), 1000, () => now);
    const p = processors(limiter);
    h.meta.failNext = new GraphApiError("Throughput reached", 400, 130429, null, "t", false, "invalid_request");
    const e = await p.outbound({ name: "deliver", data: jobs[0]!.data }).catch((x) => x);
    expect(e).toBeInstanceOf(RetryLater);
    expect((e as RetryLater).delayMs).toBe(2000);
    // Alpha's next message waits without calling Meta; beta is unaffected.
    const held = await p.outbound({ name: "deliver", data: jobs[1]!.data }).catch((x) => x);
    expect(held).toBeInstanceOf(RetryLater);
    expect(sends()).toHaveLength(1);
    expect(await p.outbound({ name: "deliver", data: jobs[2]!.data })).toMatchObject({ status: "sent" });
    now += 2500;
    expect(await p.outbound({ name: "deliver", data: jobs[1]!.data })).toMatchObject({ status: "sent" });
    expect(await p.outbound({ name: "deliver", data: jobs[0]!.data })).toMatchObject({ status: "sent" });
  });

  it("a status that arrives before our own send was recorded is retried, then dropped", async () => {
    const b = await whatsappBrand(h, "acme");
    await postWebhook(h, status(b.pnid, { id: "wamid.not-yet", status: "delivered", timestamp: sec(h.clock.now) }));
    const job = h.queue.take("webhooks")[0]!;
    await expect(processWebhookEvent(h.deps, Number(job.data.eventId))).rejects.toThrow(/not recorded yet/);
    h.clock.now = later(11 * 60_000);
    expect(await processWebhookEvent(h.deps, Number(job.data.eventId))).toMatchObject({ handled: "status_unknown_message" });
  });
});

// --- 6. Campaign delivery bookkeeping ----------------------------------------------------------------

describe("campaign recipients follow delivery", () => {
  it("marks recipients sent on delivery (so replies count), failed on a failed status, and 131050 revokes marketing consent", async () => {
    const b = await whatsappBrand(h, "acme", { testRecipients: [TEST_NUMBER, "+919800000002"] });
    const promo = await template(b.brandId, { name: "promo", category: "MARKETING" });
    const cids: string[] = [];
    for (const phone of [TEST_NUMBER, "+919800000002"]) {
      const c = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/contacts`, headers: b.auth, payload: { phone } })).json().id;
      await grantConsent(b.brandId, b.auth, c);
      cids.push(c);
    }
    const { rows } = await h.owner.query("INSERT INTO campaigns (brand_id, name, template_id, status, created_by) VALUES ($1,'Winter',$2,'approved','test') RETURNING id", [b.brandId, promo]);
    await h.deps.queue.enqueue("campaigns", "campaign.dispatch", { brandId: b.brandId, campaignId: rows[0].id });
    await run();
    let recips = (await h.owner.query("SELECT contact_id, status, skip_reason, message_id FROM campaign_recipients WHERE campaign_id = $1 ORDER BY contact_id", [rows[0].id])).rows;
    expect(recips.map((r) => [r.status, r.skip_reason])).toEqual([["sent", null], ["sent", null]]);

    // The first customer replies: counted as a campaign reply.
    await deliver(text(b.pnid, "Interested!"));
    expect(await events(b.brandId, "campaign.replied")).toEqual([expect.objectContaining({ campaign_id: rows[0].id })]);

    // The second customer has stopped marketing messages inside WhatsApp (131050).
    const second = recips.find((r) => r.contact_id === cids[1])!;
    const wamid = (await h.owner.query("SELECT wa_message_id FROM messages WHERE id = $1", [second.message_id])).rows[0].wa_message_id;
    await deliver(status(b.pnid, { id: wamid, status: "failed", timestamp: sec(h.clock.now), errors: [{ code: 131050, title: "Unable to deliver the message. This recipient has chosen to stop receiving marketing messages on WhatsApp from your business." }] }));
    recips = (await h.owner.query("SELECT contact_id, status, skip_reason FROM campaign_recipients WHERE campaign_id = $1 AND contact_id = $2", [rows[0].id, cids[1]])).rows;
    expect(recips[0]).toMatchObject({ status: "failed", skip_reason: "meta_131050" });
    const consent = (await h.owner.query("SELECT status, source FROM contact_consent_current WHERE contact_id = $1", [cids[1]])).rows[0];
    expect(consent).toEqual({ status: "revoked", source: "meta_error_131050" });
  });
});

// --- 7. Approval-gated test message ------------------------------------------------------------------

describe("POST /whatsapp/test-message (approval-gated)", () => {
  async function testMessage(brandId: string, auth: Record<string, string>, payload: Record<string, unknown>) {
    return h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/whatsapp/test-message`, headers: auth, payload });
  }
  async function decideAs(brandId: string, id: string, auth: Record<string, string>) {
    return h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/approvals/${id}/decision`, headers: auth, payload: { decision: "approve" } });
  }

  it("needs a different person's approval, refuses self-approval and machines, then sends exactly one message to the test number", async () => {
    const b = await whatsappBrand(h, "mikxx");
    const t = await template(b.brandId, { name: "hello_test", category: "UTILITY" });

    // Only registered test recipients, valid numbers, approved templates.
    expect((await testMessage(b.brandId, b.auth, { to: "+919811112222", template_id: t })).json().error.code).toBe("policy.not_test_recipient");
    expect((await testMessage(b.brandId, b.auth, { to: "12", template_id: t })).statusCode).toBe(400);
    const pending = await template(b.brandId, { name: "draft_one", category: "UTILITY", status: "PENDING" });
    expect((await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: pending })).json().error.code).toBe("policy.template_not_approved");
    expect((await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: t, text: "both" })).statusCode).toBe(400);
    const viewer = await createUser(h, "viewer@mikxx.test");
    await addMember(h, viewer.id, b.brandId, "viewer");
    expect((await testMessage(b.brandId, bearer(viewer.token), { to: TEST_NUMBER, template_id: t })).statusCode).toBe(403);

    const req = await testMessage(b.brandId, b.auth, { to: "98000 00001", template_id: t, justification: "Pilot check" });
    expect(req.statusCode).toBe(202);
    const approval = req.json().approval;
    expect(approval).toMatchObject({ action: "whatsapp.test_send", status: "pending" });
    expect(approval.title).toContain("+91••••••0001");
    // Requesting sends nothing.
    expect(h.queue.jobs).toHaveLength(0);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM messages")).rows[0].n).toBe(0);
    // One pending request per phone number.
    expect((await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: t })).statusCode).toBe(409);

    // The requester cannot approve; a machine key cannot decide at all.
    expect((await decideAs(b.brandId, approval.id, b.auth)).statusCode).toBe(403);
    const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
    const key = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/api-keys`, headers: bearer(sa.token), payload: { name: "claude", client_kind: "mcp", scopes: ["approvals.read", "approvals.request"] } })).json().key as string;
    expect((await decideAs(b.brandId, approval.id, bearer(key))).statusCode).toBe(403);

    const appr = await approver(b.brandId, "approver@mikxx.test");
    const ok = await decideAs(b.brandId, approval.id, bearer(appr.token));
    expect(ok.json()).toMatchObject({ status: "executed", result: { status: "queued", to: "+91••••••0001" } });
    const messageId = ok.json().result.message_id;
    await run();
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.args[1]).toMatchObject({ to: TEST_NUMBER, message: { type: "template", name: "hello_test" } });
    const m = (await h.owner.query("SELECT status, sent_by_kind, sent_by_id, policy_decision FROM messages WHERE id = $1", [messageId])).rows[0];
    expect(m).toMatchObject({ status: "sent", sent_by_kind: "system", sent_by_id: `whatsapp.test_send:${approval.id}`, policy_decision: { test_send_approval_id: approval.id } });

    // Executed once: a second decision is refused and nothing more is sent.
    const again = await decideAs(b.brandId, approval.id, bearer((await approver(b.brandId, "second@mikxx.test")).token));
    expect(again.statusCode).toBe(403);
    await run();
    expect(sends()).toHaveLength(1);

    const st = (await h.app.inject({ method: "GET", url: `/v1/brands/${b.brandId}/whatsapp/status`, headers: b.auth })).json();
    expect(st.test_sends[0]).toMatchObject({ approval_id: approval.id, status: "executed", message_status: "sent" });
  });

  it("a machine client may request; the executor refuses when outbound is paused or the policy says no (text outside the window)", async () => {
    const b = await whatsappBrand(h, "mikxx");
    const appr = await approver(b.brandId, "approver@mikxx.test");
    const sa = await createUser(h, "root@mikxx.test", { superadmin: true });
    const key = (await h.app.inject({ method: "POST", url: `/v1/brands/${b.brandId}/api-keys`, headers: bearer(sa.token), payload: { name: "claude", client_kind: "mcp", scopes: ["approvals.read", "approvals.request"] } })).json().key as string;

    const r1 = await testMessage(b.brandId, bearer(key), { to: TEST_NUMBER, text: "Hello from Mikxx (test)" });
    expect(r1.statusCode).toBe(202);
    const a1 = (await h.owner.query("SELECT requested_by_kind FROM approval_requests WHERE id = $1", [r1.json().approval.id])).rows[0];
    expect(a1.requested_by_kind).toBe("mcp");
    // The test number never wrote to us: free-form text is outside the 24h window.
    const d1 = await decideAs(b.brandId, r1.json().approval.id, bearer(appr.token));
    expect(d1.json().status).toBe("failed");
    expect(JSON.stringify(d1.json().result)).toContain("outside_service_window");

    const t = await template(b.brandId, { name: "hello_test", category: "UTILITY" });
    const r2 = await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: t });
    await h.owner.query("UPDATE platform_settings SET value = 'true' WHERE key = 'outbound_paused'");
    const d2 = await decideAs(b.brandId, r2.json().approval.id, bearer(appr.token));
    expect(d2.json().status).toBe("failed");
    expect(JSON.stringify(d2.json().result)).toContain("paused");
    await run();
    expect(sends()).toHaveLength(0);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM messages")).rows[0].n).toBe(0);
    // Paused at request time too.
    expect((await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: t })).json().error.code).toBe("policy.platform_paused");
  });

  it("is refused while WhatsApp is disabled for the brand", async () => {
    const b = await whatsappBrand(h, "off", { state: "disabled" });
    const t = await template(b.brandId, { name: "hello_test", category: "UTILITY" });
    expect((await testMessage(b.brandId, b.auth, { to: TEST_NUMBER, template_id: t })).json().error.code).toBe("policy.integration_disabled");
  });
});
