import { createHash } from "node:crypto";
import { bearer, type Harness } from "../integration/harness.ts";

/** Shared seeding helpers for worker B's integration tests (growth, ads, CRM, integrations, workflows). */

export async function decideApproval(h: Harness, brandId: string, approvalId: string, token: string, decision: "approve" | "reject" = "approve") {
  return h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/approvals/${approvalId}/decision`, headers: bearer(token), payload: { decision } });
}

export async function seedContact(
  h: Harness,
  brandId: string,
  c: { phone?: string | null; name?: string; consent?: "granted" | "revoked"; optedOut?: boolean; tags?: string[]; stage?: string; score?: number },
): Promise<string> {
  const { rows } = await h.owner.query<{ id: string }>(
    `INSERT INTO contacts (brand_id, phone_e164, name, tags, opted_out_at, crm_stage, lead_score) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [brandId, c.phone ?? null, c.name ?? "Contact", c.tags ?? [], c.optedOut ? new Date() : null, c.stage ?? "new", c.score ?? 0],
  );
  const id = rows[0]!.id;
  if (c.consent) {
    await h.owner.query(
      "INSERT INTO consent_events (brand_id, contact_id, channel, purpose, status, source, evidence) VALUES ($1,$2,'whatsapp','marketing',$3,'test',$4)",
      [brandId, id, c.consent, { form: "test" }],
    );
  }
  return id;
}

export async function seedMarketingSends(h: Harness, brandId: string, contactId: string, n: number) {
  for (let i = 0; i < n; i++) {
    await h.owner.query(
      "INSERT INTO messages (brand_id, contact_id, direction, kind, purpose, body, status) VALUES ($1,$2,'outbound','template','marketing','{}','sent')",
      [brandId, contactId],
    );
  }
}

export async function seedTemplate(h: Harness, brandId: string, t: { name?: string; category?: string; status?: string } = {}): Promise<string> {
  const { rows } = await h.owner.query<{ id: string }>(
    "INSERT INTO message_templates (brand_id, name, language, category, status) VALUES ($1,$2,'en',$3,$4) RETURNING id",
    [brandId, t.name ?? "promo_offer", t.category ?? "MARKETING", t.status ?? "APPROVED"],
  );
  return rows[0]!.id;
}

export async function seedChannel(h: Harness, brandId: string, kind: string, externalId: string, extra: { metadata?: Record<string, unknown>; testRecipients?: string[] } = {}): Promise<string> {
  const { rows } = await h.owner.query<{ id: string }>(
    "INSERT INTO channel_accounts (brand_id, kind, external_id, metadata, test_recipients) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    [brandId, kind, externalId, extra.metadata ?? {}, extra.testRecipients ?? []],
  );
  return rows[0]!.id;
}

export async function setIntegration(h: Harness, brandId: string, provider: string, activation: string, status = "sandbox_verified") {
  await h.owner.query("UPDATE integrations SET activation_state = $3, status = $4 WHERE brand_id = $1 AND provider = $2", [brandId, provider, activation, status]);
}

export async function setLiveMode(h: Harness, on: boolean) {
  await h.owner.query("UPDATE platform_settings SET value = $1 WHERE key = 'live_mode'", [JSON.stringify(on)]);
}

export async function storeCred(h: Harness, brandId: string, token: string, provider: string, secret: string, environment: "sandbox" | "live" = "sandbox") {
  const r = await h.app.inject({ method: "POST", url: `/v1/brands/${brandId}/credentials`, headers: bearer(token), payload: { provider, secret, environment } });
  if (r.statusCode !== 201) throw new Error(`storeCred failed: ${r.statusCode} ${r.body}`);
  return r.json() as { id: string; fingerprint: string };
}

export async function auditActions(h: Harness, brandId: string): Promise<string[]> {
  const { rows } = await h.owner.query<{ action: string }>("SELECT action FROM audit_log WHERE brand_id = $1 ORDER BY id", [brandId]);
  return rows.map((r) => r.action);
}

/** A small catalog in the CatalogEntry shape the generator emits (ids chosen to avoid the real MX-001..120 range). */
export function fixtureCatalog(version = "1.0.0") {
  const base = {
    kind: "workflow" as const,
    category: "test",
    version,
    description: "fixture",
    trigger: { type: "manual" as const, detail: "test" },
    inputs: {},
    outputs: {},
    steps: ["call api"],
    api_calls: [{ method: "POST" as const, path: "/v1/brands/{brandId}/workflow-runs", purpose: "report" }],
    integrations: ["internal" as const],
    mcp_tools: [],
    requires_approval: false,
    approval_actions: [],
  };
  const hash = (s: string) => createHash("sha256").update(s + version).digest("hex");
  return [
    {
      ...base,
      id: "SW-990",
      name: "Fixture subworkflow",
      kind: "subworkflow" as const,
      phase: 1,
      subworkflows: [],
      depends_on: [],
      default_config: {},
      config_schema: { type: "object", properties: {}, additionalProperties: false },
      definition_hash: hash("SW-990"),
    },
    {
      ...base,
      id: "MX-990",
      name: "Fixture base workflow",
      phase: 2,
      subworkflows: ["SW-990"],
      depends_on: [],
      default_config: { batch_size: 50 },
      config_schema: { type: "object", properties: { batch_size: { type: "integer", minimum: 1, maximum: 500 } }, additionalProperties: false },
      definition_hash: hash("MX-990"),
    },
    {
      ...base,
      id: "MX-991",
      name: "Fixture dependent workflow",
      phase: 9,
      category: "growth",
      subworkflows: [],
      depends_on: ["MX-990"],
      requires_approval: true,
      approval_actions: ["campaign.launch"],
      default_config: { tone: "friendly" },
      config_schema: { type: "object", properties: { tone: { type: "string", enum: ["friendly", "formal"] } }, required: ["tone"], additionalProperties: false },
      definition_hash: hash("MX-991"),
    },
  ];
}

/**
 * Brand with an integrations row for every provider the live schema allows (migration 0004
 * changed the provider list) and a zero ad budget. Reads the allowed list from the CHECK constraint so the
 * helper keeps working while the shared harness catches up.
 */
export async function createBrandB(h: Harness, slug: string): Promise<string> {
  const { rows } = await h.owner.query<{ id: string }>("INSERT INTO brands (slug, name) VALUES ($1,$2) RETURNING id", [slug, slug.toUpperCase()]);
  const id = rows[0]!.id;
  const def = await h.owner.query<{ d: string }>("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'integrations_provider_check'");
  const providers = [...(def.rows[0]?.d ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
  for (const p of providers) await h.owner.query("INSERT INTO integrations (brand_id, provider) VALUES ($1,$2)", [id, p]);
  await h.owner.query("INSERT INTO ad_budgets (brand_id) VALUES ($1)", [id]);
  return id;
}
