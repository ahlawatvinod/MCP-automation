import { openSecret, sealSecret } from "@mikxx/core";
import { audit, one, type Tx } from "../db.ts";
import type { Deps, MetaCredentials } from "../deps.ts";
import { policyDenied } from "../errors.ts";

export type Provider = "meta_app" | "whatsapp" | "meta_marketing" | "anthropic" | "smtp" | "custom" | "custom_webhook" | "website_api" | "hostinger_email" | "telegram" | "gmail" | "google_calendar" | "google_drive" | "google_sheets" | "google_analytics" | "linkedin" | "razorpay" | "stripe" | "sms";
export type IntegrationProvider = "whatsapp" | "meta_graph" | "meta_marketing" | "anthropic" | "custom_webhook" | "website_api" | "smtp" | "hostinger_email" | "telegram" | "gmail" | "google_calendar" | "google_drive" | "google_sheets" | "google_analytics" | "linkedin" | "razorpay" | "stripe" | "sms";
export type ChannelKind = "waba" | "whatsapp_phone" | "facebook_page" | "instagram_account" | "ad_account" | "lead_form";

export interface ChannelRow {
  id: string;
  brand_id: string;
  kind: ChannelKind;
  external_id: string;
  display_name: string | null;
  credential_id: string | null;
  metadata: Record<string, unknown>;
  test_recipients: string[];
}

export interface IntegrationRow {
  brand_id: string;
  provider: IntegrationProvider;
  activation_state: "disabled" | "sandbox" | "live";
  status: "not_configured" | "configured" | "sandbox_verified" | "live_verified" | "failing";
  last_test_at: Date | null;
  last_test_result: unknown;
}

/** Stores a secret encrypted with the brand's derived key. Returns the safe fingerprint. */
export async function storeCredential(
  tx: Tx,
  deps: Deps,
  brandId: string,
  c: { provider: Provider; label: string; secret: string; environment: "sandbox" | "live"; actorId: string | null },
): Promise<{ id: string; fingerprint: string }> {
  const sealed = sealSecret(deps.masterKey, brandId, c.secret);
  const row = await one<{ id: string }>(
    tx,
    `INSERT INTO credentials (brand_id, provider, label, ciphertext, iv, auth_tag, key_version, fingerprint, environment, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (brand_id, provider, label) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv,
       auth_tag = EXCLUDED.auth_tag, key_version = EXCLUDED.key_version, fingerprint = EXCLUDED.fingerprint,
       environment = EXCLUDED.environment, rotated_at = now()
     RETURNING id`,
    [brandId, c.provider, c.label, sealed.ciphertext, sealed.iv, sealed.authTag, sealed.keyVersion, sealed.fingerprint, c.environment, c.actorId],
  );
  await audit(tx, { brandId, actorKind: c.actorId ? "user" : "system", actorId: c.actorId, action: "credential.stored", targetType: "credential", targetId: row!.id, metadata: { provider: c.provider, label: c.label, fingerprint: sealed.fingerprint } });
  return { id: row!.id, fingerprint: sealed.fingerprint };
}

/** Decrypts a credential by id. Never log or return the result to a client. */
export async function readCredential(tx: Tx, deps: Deps, brandId: string, credentialId: string): Promise<string> {
  const row = await one<{ ciphertext: Buffer; iv: Buffer; auth_tag: Buffer; key_version: number }>(
    tx,
    "SELECT ciphertext, iv, auth_tag, key_version FROM credentials WHERE id = $1 AND brand_id = $2",
    [credentialId, brandId],
  );
  if (!row) throw policyDenied("credential_missing", "Credential not found for this brand");
  return openSecret(deps.masterKey, brandId, { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyVersion: row.key_version });
}

export async function findCredentialByProvider(tx: Tx, deps: Deps, brandId: string, provider: Provider, label = "default"): Promise<string | null> {
  const row = await one<{ id: string }>(tx, "SELECT id FROM credentials WHERE brand_id = $1 AND provider = $2 AND label = $3", [brandId, provider, label]);
  return row ? readCredential(tx, deps, brandId, row.id) : null;
}

export async function getChannel(tx: Tx, kind: ChannelKind, id?: string): Promise<ChannelRow | null> {
  return id
    ? one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = $1 AND id = $2", [kind, id])
    : one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = $1 ORDER BY created_at LIMIT 1", [kind]);
}

/** Token for a channel: its own credential if linked, else the brand's provider default. */
export async function channelCredentials(tx: Tx, deps: Deps, brandId: string, channel: ChannelRow, fallback: Provider): Promise<MetaCredentials> {
  const token = channel.credential_id
    ? await readCredential(tx, deps, brandId, channel.credential_id)
    : await findCredentialByProvider(tx, deps, brandId, fallback);
  if (!token) throw policyDenied("credential_missing", `No ${fallback} access token configured for this brand`);
  return { accessToken: token };
}

export async function getIntegration(tx: Tx, provider: IntegrationProvider): Promise<IntegrationRow> {
  const row = await one<IntegrationRow>(tx, "SELECT * FROM integrations WHERE provider = $1", [provider]);
  return row ?? { brand_id: "", provider, activation_state: "disabled", status: "not_configured", last_test_at: null, last_test_result: null };
}
