import { signMetaPayload } from "@mikxx/core";
import { storeCredential } from "../../apps/api/src/services/credentials.ts";
import { processWebhookEvent } from "../../apps/api/src/services/inbound.ts";
import { deliverMessage } from "../../apps/api/src/services/messaging.ts";
import { addMember, bearer, createBrand, createUser, TEST_ENV, type Harness } from "./harness.ts";

/** A brand with WhatsApp in sandbox mode, a phone number channel, a WABA and an access token. */
export async function whatsappBrand(h: Harness, slug: string, opts: { testRecipients?: string[]; state?: "disabled" | "sandbox" | "live" } = {}) {
  const brandId = await createBrand(h, slug);
  const pnid = `pnid-${slug}`;
  const wabaId = `waba-${slug}`;
  await h.owner.query("UPDATE integrations SET activation_state = $2, status = 'configured' WHERE brand_id = $1 AND provider = 'whatsapp'", [brandId, opts.state ?? "sandbox"]);
  const cred = await h.deps.db.brand(brandId, (tx) =>
    storeCredential(tx, h.deps, brandId, { provider: "whatsapp", label: "default", secret: `EAAG-test-token-${slug}`, environment: "sandbox", actorId: null }),
  );
  await h.owner.query(
    `INSERT INTO channel_accounts (brand_id, kind, external_id, credential_id, metadata, test_recipients)
     VALUES ($1,'whatsapp_phone',$2,$3,$4,$5), ($1,'waba',$6,$3,'{}','{}')`,
    [brandId, pnid, cred.id, { phone_number_id: pnid }, opts.testRecipients ?? ["+919800000001"], wabaId],
  );
  const admin = await createUser(h, `admin@${slug}.test`);
  await addMember(h, admin.id, brandId, "brand_admin");
  return { brandId, pnid, wabaId, admin, auth: bearer(admin.token), token: `EAAG-test-token-${slug}` };
}

export function waInbound(pnid: string, from: string, id: string, text: string, opts: { name?: string; type?: string } = {}) {
  const type = opts.type ?? "text";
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
              messages: [type === "text" ? { from, id, timestamp: String(Math.floor(Date.now() / 1000)), type, text: { body: text } } : { from, id, timestamp: String(Math.floor(Date.now() / 1000)), type, [type]: { id: "media1" } }],
            },
          },
        ],
      },
    ],
  };
}

export function waStatus(pnid: string, wamid: string, status: string) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: { metadata: { phone_number_id: pnid }, statuses: [{ id: wamid, status, timestamp: "1765900001", recipient_id: "919800000001" }] } }] }],
  };
}

export async function postWebhook(h: Harness, body: unknown, secret: string = TEST_ENV.META_APP_SECRET) {
  const raw = JSON.stringify(body);
  return h.app.inject({
    method: "POST",
    url: "/webhooks/meta",
    headers: { "content-type": "application/json", "x-hub-signature-256": signMetaPayload(raw, secret) },
    payload: raw,
  });
}

/** Drains the in-memory queue the way the worker would (webhooks first, then deliveries). */
export async function drain(h: Harness) {
  const results: unknown[] = [];
  for (let round = 0; round < 5; round++) {
    const jobs = h.queue.take();
    if (!jobs.length) break;
    for (const j of jobs) {
      if (j.queue === "webhooks") results.push(await processWebhookEvent(h.deps, Number(j.data.eventId)));
      else if (j.queue === "outbound") results.push(await deliverMessage(h.deps, j.data as { brandId: string; messageId: string }));
    }
  }
  return results;
}

/** Inbound message through the real route + processing; returns the processing outcomes. */
export async function receive(h: Harness, pnid: string, from: string, id: string, text: string) {
  const res = await postWebhook(h, waInbound(pnid, from, id, text));
  if (res.statusCode !== 200) throw new Error(`webhook answered ${res.statusCode}: ${res.body}`);
  return drain(h);
}
