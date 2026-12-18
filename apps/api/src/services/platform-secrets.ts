import { openSecret, sealSecret } from "@mikxx/core";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";

/**
 * Platform-level secrets (one per key, not per brand): Meta app secret, platform Anthropic
 * key, webhook verify token. Encrypted with the vault's "platform" derivation context.
 * Call only inside db.platform(...). Plaintext never leaves the server: list/mask returns
 * fingerprints only, and readPlatformSecret results must never be logged or sent to a client.
 */
export const PLATFORM_CONTEXT = "platform";

export const PLATFORM_SECRET_KEYS = [
  "meta.app_secret",
  "meta.system_user_token",
  "meta.webhook_verify_token",
  "anthropic.api_key",
  "google.oauth_client_secret",
  "linkedin.oauth_client_secret",
] as const;
export type PlatformSecretKey = (typeof PLATFORM_SECRET_KEYS)[number];

export interface PlatformSecretInfo {
  key: string;
  fingerprint: string;
  environment: "sandbox" | "live";
  updated_at: Date;
  last_test_at: Date | null;
  last_test_result: unknown;
}

export async function storePlatformSecret(
  tx: Tx,
  deps: Pick<Deps, "masterKey">,
  key: PlatformSecretKey,
  value: string,
  opts: { environment?: "sandbox" | "live"; actorId: string | null },
): Promise<{ fingerprint: string }> {
  const sealed = sealSecret(deps.masterKey, PLATFORM_CONTEXT, value);
  await tx.query(
    `INSERT INTO platform_secrets (key, ciphertext, iv, auth_tag, key_version, fingerprint, environment, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (key) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
       key_version = EXCLUDED.key_version, fingerprint = EXCLUDED.fingerprint, environment = EXCLUDED.environment,
       updated_by = EXCLUDED.updated_by, updated_at = now(), last_test_at = NULL, last_test_result = NULL`,
    [key, sealed.ciphertext, sealed.iv, sealed.authTag, sealed.keyVersion, sealed.fingerprint, opts.environment ?? "sandbox", opts.actorId],
  );
  await audit(tx, { brandId: null, actorKind: opts.actorId ? "user" : "system", actorId: opts.actorId, action: "platform_secret.stored", targetType: "platform_secret", targetId: key, metadata: { fingerprint: sealed.fingerprint } });
  return { fingerprint: sealed.fingerprint };
}

/** Decrypted value, or null when not stored. Never log or return it to a client. */
export async function readPlatformSecret(tx: Tx, deps: Pick<Deps, "masterKey">, key: PlatformSecretKey): Promise<string | null> {
  const row = await one<{ ciphertext: Buffer; iv: Buffer; auth_tag: Buffer; key_version: number }>(
    tx,
    "SELECT ciphertext, iv, auth_tag, key_version FROM platform_secrets WHERE key = $1",
    [key],
  );
  if (!row) return null;
  return openSecret(deps.masterKey, PLATFORM_CONTEXT, { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyVersion: row.key_version });
}

export async function deletePlatformSecret(tx: Tx, key: PlatformSecretKey, actorId: string): Promise<boolean> {
  const r = await tx.query("DELETE FROM platform_secrets WHERE key = $1", [key]);
  if (r.rowCount) await audit(tx, { brandId: null, actorKind: "user", actorId, action: "platform_secret.deleted", targetType: "platform_secret", targetId: key });
  return (r.rowCount ?? 0) > 0;
}

export async function recordPlatformSecretTest(tx: Tx, key: PlatformSecretKey, result: { ok: boolean; detail: Record<string, unknown> }): Promise<void> {
  await tx.query("UPDATE platform_secrets SET last_test_at = now(), last_test_result = $2 WHERE key = $1", [key, result]);
}

/** Safe listing: fingerprints and test state only. */
export async function listPlatformSecrets(tx: Tx): Promise<PlatformSecretInfo[]> {
  return many<PlatformSecretInfo>(tx, "SELECT key, fingerprint, environment, updated_at, last_test_at, last_test_result FROM platform_secrets ORDER BY key");
}
