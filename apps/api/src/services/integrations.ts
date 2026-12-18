import { emitEvent } from "../engine/events.ts";
import Anthropic from "@anthropic-ai/sdk";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";
import { readPlatformSecret } from "./platform-secrets.ts";
import { DIRECT_PROVIDERS, isDirect, probeDirect, readConfig } from "./direct-connectors.ts";
import {
  findCredentialByProvider,
  getIntegration,
  readCredential,
  type ChannelRow,
  type IntegrationProvider,
  type IntegrationRow,
  type Provider,
} from "./credentials.ts";

/**
 * Integration lifecycle: not_configured → configured (credential stored) → sandbox_verified
 * (a real authenticated call succeeded) → live (approved by two people incl. a superadmin)
 * → live_verified (a real call succeeded while live). A failed test sets `failing`.
 * Test results are recorded exactly as they happened; nothing here fakes success.
 * Probes: Meta providers call GET /me (MetaGateway.whoAmI); anthropic calls models.retrieve;
 * the direct connectors (services/direct-connectors.ts) ping, verify SMTP or call getMe.
 */

/** Meta and Anthropic (since 0004), plus the direct connectors (0013). */
export type Integration = IntegrationProvider;
export const INTEGRATION_PROVIDERS: Integration[] = ["whatsapp", "meta_graph", "meta_marketing", "anthropic", ...DIRECT_PROVIDERS];

/** Which integration a stored credential configures. */
export const CREDENTIAL_TO_INTEGRATION: Partial<Record<Provider, Integration>> = {
  whatsapp: "whatsapp",
  meta_app: "meta_graph",
  meta_marketing: "meta_marketing",
  anthropic: "anthropic",
  ...Object.fromEntries(DIRECT_PROVIDERS.map((d) => [d, d])),
};

export async function markConfigured(tx: Tx, brandId: string, provider: Provider): Promise<void> {
  const integration = CREDENTIAL_TO_INTEGRATION[provider];
  if (!integration) return;
  await tx.query(
    `INSERT INTO integrations (brand_id, provider, status) VALUES ($1,$2,'configured')
     ON CONFLICT (brand_id, provider) DO UPDATE SET status = 'configured', updated_at = now()
       WHERE integrations.status IN ('not_configured','failing')`,
    [brandId, integration],
  );
}

// Probes ------------------------------------------------------------------------------------
export interface ProbeResult {
  ok: boolean;
  detail: Record<string, unknown>;
}

export type AnthropicProbe = (apiKey: string, model: string) => Promise<{ id: string }>;
const sdkProbe: AnthropicProbe = async (apiKey, model) => {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 15_000 });
  const m = await client.models.retrieve(model);
  return { id: m.id };
};
let anthropicProbe: AnthropicProbe = sdkProbe;
/** Tests inject a probe; production uses the SDK (GET /v1/models/{model}). */
export function setAnthropicProbe(fn: AnthropicProbe | null): void {
  anthropicProbe = fn ?? sdkProbe;
}
/** The current probe (injected in tests). Used by the setup wizard's platform Anthropic item. */
export function runAnthropicProbe(apiKey: string, model: string): Promise<{ id: string }> {
  return anthropicProbe(apiKey, model);
}

function redact(msg: string, secrets: (string | null | undefined)[]): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out.slice(0, 500);
}

interface Material {
  secret: string | null;
  environment: "sandbox" | "live" | null;
  source: string;
}

async function credentialFor(tx: Tx, deps: Deps, brandId: string, provider: Provider, channelKind?: string): Promise<Material> {
  if (channelKind) {
    const ch = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = $1 AND credential_id IS NOT NULL ORDER BY created_at LIMIT 1", [channelKind]);
    if (ch?.credential_id) {
      const env = await one<{ environment: "sandbox" | "live" }>(tx, "SELECT environment FROM credentials WHERE id = $1", [ch.credential_id]);
      return { secret: await readCredential(tx, deps, brandId, ch.credential_id), environment: env?.environment ?? null, source: `channel:${ch.kind}` };
    }
  }
  const row = await one<{ environment: "sandbox" | "live" }>(tx, "SELECT environment FROM credentials WHERE provider = $1 AND label = 'default'", [provider]);
  return { secret: await findCredentialByProvider(tx, deps, brandId, provider), environment: row?.environment ?? null, source: `credential:${provider}` };
}

/** Performs one real authenticated call for the provider. Never throws; returns what happened. */
async function probe(deps: Deps, brandId: string, provider: Integration, m: Material, config: Record<string, unknown> | null): Promise<ProbeResult> {
  if (!m.secret) return { ok: false, detail: { error: "no_credential", message: `No credential stored for ${provider}` } };
  if (isDirect(provider)) return probeDirect(deps.connectors, provider, m.secret, config, deps.now(), { deps, brandId });
  try {
    switch (provider) {
      case "whatsapp":
      case "meta_graph":
      case "meta_marketing": {
        const me = await deps.meta.whoAmI({ accessToken: m.secret });
        return { ok: true, detail: { call: "graph.whoAmI", id: me.id, name: me.name ?? null } };
      }
      case "anthropic": {
        const r = await anthropicProbe(m.secret, deps.config.CLAUDE_MODEL);
        return { ok: true, detail: { call: "anthropic.models.retrieve", model: r.id } };
      }
    }
    return { ok: false, detail: { error: "no_probe", message: `No test call for ${provider}` } };
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    return { ok: false, detail: { error: err.name || "Error", message: redact(err.message, [m.secret]), http_status: err.status ?? null } };
  }
}

const PROVIDER_CREDENTIAL: Record<Integration, { provider: Provider; channelKind?: string }> = {
  whatsapp: { provider: "whatsapp", channelKind: "whatsapp_phone" },
  meta_graph: { provider: "meta_app", channelKind: "facebook_page" },
  meta_marketing: { provider: "meta_marketing", channelKind: "ad_account" },
  anthropic: { provider: "anthropic" },
  ...(Object.fromEntries(DIRECT_PROVIDERS.map((d) => [d, { provider: d }])) as Record<(typeof DIRECT_PROVIDERS)[number], { provider: Provider }>),
};

/**
 * Runs the real test call. Credentials are read in one transaction, the network call
 * happens outside any transaction, and the outcome is written in a second one.
 */
export async function testIntegration(deps: Deps, brandId: string, provider: Integration, actor: { kind: string; id: string }): Promise<{ provider: string; ok: boolean; status: string; result: Record<string, unknown> }> {
  const spec = PROVIDER_CREDENTIAL[provider];
  const { material, config } = await deps.db.brand(brandId, async (tx) => {
    const m = await credentialFor(tx, deps, brandId, spec.provider, spec.channelKind);
    return { material: m, config: isDirect(provider) ? await readConfig(tx, provider) : null };
  });
  // Anthropic uses the same key order as support replies: brand key, then the platform key saved
  // in Setup (vault), then ANTHROPIC_API_KEY.
  if (provider === "anthropic" && !material.secret) {
    const vault = await deps.db.platform((tx) => readPlatformSecret(tx, deps, "anthropic.api_key"));
    if (vault) Object.assign(material, { secret: vault, environment: "live" as const, source: "platform:vault" });
    else if (deps.config.ANTHROPIC_API_KEY) Object.assign(material, { secret: deps.config.ANTHROPIC_API_KEY, environment: "live" as const, source: "platform:ANTHROPIC_API_KEY" });
  }
  const started = Date.now();
  const r = await probe(deps, brandId, provider, material, config);
  const at = deps.now();
  const result = { ok: r.ok, at: at.toISOString(), duration_ms: Date.now() - started, credential_source: material.source, environment: material.environment, ...r.detail };

  return deps.db.brand(brandId, async (tx) => {
    const current = await getIntegration(tx, provider);
    let status: IntegrationRow["status"];
    if (!r.ok) status = material.secret ? "failing" : "not_configured";
    else status = current.activation_state === "live" && material.environment === "live" ? "live_verified" : "sandbox_verified";
    await tx.query(
      `INSERT INTO integrations (brand_id, provider, status, last_test_at, last_test_result) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (brand_id, provider) DO UPDATE SET status = EXCLUDED.status, last_test_at = EXCLUDED.last_test_at,
         last_test_result = EXCLUDED.last_test_result, updated_at = now()`,
      [brandId, provider, status, at, result],
    );
    await audit(tx, { brandId, actorKind: actor.kind as "user", actorId: actor.id, action: r.ok ? "integration.test_passed" : "integration.test_failed", targetType: "integration", targetId: provider, metadata: { status, ...(r.ok ? {} : { error: r.detail.error ?? null }) } });
    if (!r.ok && material.secret) await emitEvent(tx, brandId, "integration.test_failed", { provider, error: r.detail.error ?? null, missing_scopes: r.detail.missing_scopes ?? [] });
    return { provider, ok: r.ok, status, result };
  });
}

// Activation --------------------------------------------------------------------------------
export async function activate(
  tx: Tx,
  deps: Deps,
  brandId: string,
  provider: Integration,
  state: "disabled" | "sandbox" | "live",
  requestedBy: NewApproval["requestedBy"],
  actor: { kind: string; id: string },
  justification?: string,
): Promise<{ activation_state: string } | { approval_required: true; approval_id: string }> {
  const current = await getIntegration(tx, provider);
  if (state === "disabled") {
    await tx.query("UPDATE integrations SET activation_state = 'disabled', updated_at = now() WHERE provider = $1", [provider]);
    await audit(tx, { brandId, actorKind: actor.kind as "user", actorId: actor.id, action: "integration.disabled", targetType: "integration", targetId: provider, metadata: { from: current.activation_state } });
    return { activation_state: "disabled" };
  }
  if (state === "sandbox") {
    if (current.status === "not_configured" || current.status === "failing") {
      throw policyDenied("integration_not_ready", `${provider} is ${current.status}; store a credential and pass a test first`);
    }
    await tx.query(
      "INSERT INTO integrations (brand_id, provider, activation_state) VALUES ($1,$2,'sandbox') ON CONFLICT (brand_id, provider) DO UPDATE SET activation_state = 'sandbox', updated_at = now()",
      [brandId, provider],
    );
    await audit(tx, { brandId, actorKind: actor.kind as "user", actorId: actor.id, action: "integration.sandbox", targetType: "integration", targetId: provider, metadata: { from: current.activation_state } });
    return { activation_state: "sandbox" };
  }
  if (current.activation_state === "live") return { activation_state: "live" };
  if (current.status !== "sandbox_verified" && current.status !== "live_verified") {
    throw policyDenied("integration_not_verified", `${provider} must pass a real test (sandbox_verified) before going live; it is ${current.status}`);
  }
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "integration.activate_live",
    title: `Switch ${provider} to LIVE`,
    payload: { brand_id: brandId, provider, verified_status: current.status, last_test_at: current.last_test_at ? new Date(current.last_test_at).toISOString() : null },
    requestedBy,
    justification,
    targetType: "integration",
    targetId: `${brandId}:${provider}`,
  });
  return { approval_required: true, approval_id: a.id };
}

export async function onActivateLiveApproved(tx: Tx, approval: { id: string; brand_id: string | null }, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(p.brand_id);
  if (brandId !== approval.brand_id) throw new Error("Approval brand does not match");
  const provider = String(p.provider) as Integration;
  const current = await getIntegration(tx, provider);
  if (current.status !== "sandbox_verified" && current.status !== "live_verified") throw new Error(`${provider} is ${current.status}; re-test before going live`);
  if (current.activation_state === "disabled") throw new Error(`${provider} was disabled after the request`);
  await tx.query("UPDATE integrations SET activation_state = 'live', live_approval_id = $2, updated_at = now() WHERE brand_id = $1 AND provider = $3", [brandId, approval.id, provider]);
  await audit(tx, { brandId, actorKind: "system", action: "integration.live", targetType: "integration", targetId: provider, metadata: { approval_id: approval.id } });
  return { activation_state: "live", note: "Run the integration test again to reach live_verified" };
}

export async function listIntegrations(tx: Tx): Promise<Record<string, unknown>[]> {
  const rows = await many<IntegrationRow & { live_approval_id: string | null }>(tx, "SELECT * FROM integrations ORDER BY provider");
  const by = new Map(rows.map((r) => [r.provider, r]));
  const creds = await many<{ provider: string; n: number }>(tx, "SELECT provider, count(*)::int AS n FROM credentials GROUP BY provider");
  const credBy = new Map(creds.map((c) => [c.provider, c.n]));
  return INTEGRATION_PROVIDERS.map((p) => {
    const r = by.get(p);
    const credProvider = PROVIDER_CREDENTIAL[p].provider;
    return {
      provider: p,
      activation_state: r?.activation_state ?? "disabled",
      status: r?.status ?? "not_configured",
      last_test_at: r?.last_test_at ?? null,
      last_test_result: r?.last_test_result ?? null,
      live_approval_id: r?.live_approval_id ?? null,
      credentials: credBy.get(credProvider) ?? 0,
    };
  });
}

export function assertProvider(p: string): Integration {
  if (!INTEGRATION_PROVIDERS.includes(p as Integration)) throw policyDenied("unknown_provider", `Unknown integration ${p}`);
  return p as Integration;
}

