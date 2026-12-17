import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processWebhookEvent } from "../../apps/api/src/services/inbound.ts";
import { resetDb, startHarness, type Harness } from "./harness.ts";
import { drain, postWebhook, waInbound, waStatus, whatsappBrand } from "./worker-a-fixtures.ts";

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
});

describe("GET /webhooks/meta (verification handshake)", () => {
  it("echoes the challenge for the right token", async () => {
    const res = await h.app.inject({ method: "GET", url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=12345" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("12345");
  });
  it("refuses a wrong token", async () => {
    const res = await h.app.inject({ method: "GET", url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1" });
    expect(res.statusCode).toBe(403);
  });
});

describe("POST /webhooks/meta (signature)", () => {
  it("rejects a missing signature with 401", async () => {
    const res = await h.app.inject({ method: "POST", url: "/webhooks/meta", headers: { "content-type": "application/json" }, payload: JSON.stringify({ object: "x", entry: [] }) });
    expect(res.statusCode).toBe(401);
  });
  it("rejects a signature made with another secret", async () => {
    const res = await postWebhook(h, { object: "x", entry: [] }, "wrong-secret");
    expect(res.statusCode).toBe(401);
  });
  it("rejects a body altered after signing", async () => {
    const raw = JSON.stringify(waInbound("pnid-x", "919800000001", "wamid.A", "hi"));
    const { signMetaPayload } = await import("@mikxx/core");
    const res = await h.app.inject({
      method: "POST",
      url: "/webhooks/meta",
      headers: { "content-type": "application/json", "x-hub-signature-256": signMetaPayload(raw, "test-app-secret") },
      payload: raw.replace("hi", "hj"),
    });
    expect(res.statusCode).toBe(401);
  });
  it("answers 503 when the app secret is not configured", async () => {
    const h2 = await startHarness({ META_APP_SECRET: "" });
    try {
      const res = await postWebhook(h2, { object: "x", entry: [] });
      expect(res.statusCode).toBe(503);
    } finally {
      await h2.close();
    }
  });
});

describe("routing and idempotency", () => {
  it("stores, routes by phone_number_id and processes an inbound message once", async () => {
    const b = await whatsappBrand(h, "acme");
    const body = waInbound(b.pnid, "919800000001", "wamid.IN1", "What are your hours?");
    const first = await postWebhook(h, body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ received: 1, queued: 1, duplicates: 0 });

    const replay = await postWebhook(h, body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ received: 1, queued: 0, duplicates: 1 });

    const jobs = h.queue.jobs.filter((j) => j.queue === "webhooks");
    expect(jobs).toHaveLength(1);
    await drain(h);

    const { rows: events } = await h.owner.query("SELECT brand_id, processed_at, error FROM webhook_events");
    expect(events).toHaveLength(1);
    expect(events[0].brand_id).toBe(b.brandId);
    expect(events[0].processed_at).not.toBeNull();

    const { rows: msgs } = await h.owner.query("SELECT direction, status FROM messages WHERE brand_id = $1 AND direction = 'inbound'", [b.brandId]);
    expect(msgs).toEqual([{ direction: "inbound", status: "received" }]);
    const { rows: contacts } = await h.owner.query("SELECT phone_e164, wa_id, name, last_inbound_at FROM contacts WHERE brand_id = $1", [b.brandId]);
    expect(contacts[0]).toMatchObject({ phone_e164: "+919800000001", wa_id: "919800000001", name: "Asha" });
    expect(contacts[0].last_inbound_at).not.toBeNull();

    // Processing the same stored event again is a no-op.
    const again = await processWebhookEvent(h.deps, 1);
    expect(again.handled).toBe("skipped");
  });

  it("acknowledges events for an unknown phone number and stores them unprocessed-with-error", async () => {
    const res = await postWebhook(h, waInbound("pnid-unknown", "919800000001", "wamid.U1", "hello"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ queued: 0 });
    const { rows } = await h.owner.query("SELECT brand_id, error FROM webhook_events");
    expect(rows).toEqual([{ brand_id: null, error: "unknown_channel" }]);
    expect(h.queue.jobs).toHaveLength(0);
  });

  it("keeps brands apart: each event goes only to the brand owning the number", async () => {
    const a = await whatsappBrand(h, "alpha");
    const b = await whatsappBrand(h, "beta");
    await postWebhook(h, waInbound(a.pnid, "919800000001", "wamid.A1", "hello alpha"));
    await postWebhook(h, waInbound(b.pnid, "919800000001", "wamid.B1", "hello beta"));
    await drain(h);
    const { rows } = await h.owner.query("SELECT brand_id, body->'text'->>'body' AS text FROM messages WHERE direction = 'inbound' ORDER BY created_at");
    expect(rows).toEqual([
      { brand_id: a.brandId, text: "hello alpha" },
      { brand_id: b.brandId, text: "hello beta" },
    ]);
    // Brand A's app context cannot see brand B's contact.
    const seen = await h.deps.db.brand(a.brandId, (tx) => tx.query("SELECT brand_id FROM contacts"));
    expect(seen.rows.every((r) => r.brand_id === a.brandId)).toBe(true);
  });

  it("advances delivery status forward only, and records failures", async () => {
    const b = await whatsappBrand(h, "acme");
    await postWebhook(h, waInbound(b.pnid, "919800000001", "wamid.IN1", "What are your hours?"));
    await drain(h); // AI reply goes out through the fake gateway
    const { rows: out } = await h.owner.query("SELECT id, wa_message_id, status, policy_decision FROM messages WHERE direction = 'outbound'");
    expect(out).toHaveLength(1);
    const wamid = out[0].wa_message_id as string;
    expect(JSON.stringify(out[0])).toContain("\"status\":\"sent\"");

    await postWebhook(h, waStatus(b.pnid, wamid, "read"));
    await drain(h);
    await postWebhook(h, waStatus(b.pnid, wamid, "delivered")); // late, lower rank
    await drain(h);
    let s = await h.owner.query("SELECT status FROM messages WHERE id = $1", [out[0].id]);
    expect(s.rows[0].status).toBe("read");

    await postWebhook(h, waStatus(b.pnid, wamid, "failed"));
    await drain(h);
    s = await h.owner.query("SELECT status FROM messages WHERE id = $1", [out[0].id]);
    expect(s.rows[0].status).toBe("failed");
  });

  it("stores unsupported objects without processing them", async () => {
    const res = await postWebhook(h, { object: "whatsapp_business_account", entry: [{ id: "w", changes: [{ field: "message_template_status_update", value: { event: "APPROVED" } }] }] });
    expect(res.statusCode).toBe(200);
    const { rows } = await h.owner.query("SELECT processed_at IS NOT NULL AS done, brand_id FROM webhook_events");
    expect(rows).toEqual([{ done: true, brand_id: null }]);
  });
});
