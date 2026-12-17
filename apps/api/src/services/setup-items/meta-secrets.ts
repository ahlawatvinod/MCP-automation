import type { Tx } from "../../db.ts";
import type { Deps } from "../../deps.ts";
import { readPlatformSecret, type PlatformSecretKey } from "../platform-secrets.ts";
import { readSetting } from "./common.ts";

/**
 * Effective Meta platform material. The vault (set in the setup wizard) wins; the env
 * variables stay as a fallback so existing deployments keep working. Values returned here
 * are plaintext: use them for calls only, never log or return them.
 */
export type SecretSource = "vault" | "env" | null;

async function vault(tx: Tx, deps: Pick<Deps, "masterKey">, key: PlatformSecretKey): Promise<string | null> {
  try {
    return await readPlatformSecret(tx, deps, key);
  } catch {
    return null; // undecryptable (master key changed): treat as missing, the env fallback applies
  }
}

export async function metaApp(tx: Tx, deps: Deps): Promise<{ appId: string | null; appIdSource: "settings" | "env" | null; appSecret: string | null; secretSource: SecretSource }> {
  const setting = await readSetting<{ id?: string }>(tx, "meta.app");
  const appId = setting?.id ?? deps.config.META_APP_ID ?? null;
  const v = await vault(tx, deps, "meta.app_secret");
  const appSecret = v ?? deps.config.META_APP_SECRET ?? null;
  return {
    appId,
    appIdSource: setting?.id ? "settings" : deps.config.META_APP_ID ? "env" : null,
    appSecret,
    secretSource: v ? "vault" : deps.config.META_APP_SECRET ? "env" : null,
  };
}

export async function verifyToken(tx: Tx, deps: Deps): Promise<{ token: string | null; source: SecretSource }> {
  const v = await vault(tx, deps, "meta.webhook_verify_token");
  if (v) return { token: v, source: "vault" };
  return deps.config.META_WEBHOOK_VERIFY_TOKEN ? { token: deps.config.META_WEBHOOK_VERIFY_TOKEN, source: "env" } : { token: null, source: null };
}

export async function systemUserToken(tx: Tx, deps: Deps): Promise<string | null> {
  return vault(tx, deps, "meta.system_user_token");
}

// Webhook route cache: one platform read per minute at most, per running app.
const TTL_MS = 60_000;
const cache = new WeakMap<Deps, { at: number; appSecret: string | null; verifyToken: string | null }>();

export async function webhookSecrets(deps: Deps): Promise<{ appSecret: string | null; verifyToken: string | null }> {
  const hit = cache.get(deps);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  let entry: { at: number; appSecret: string | null; verifyToken: string | null };
  try {
    entry = await deps.db.platform(async (tx) => ({
      at: Date.now(),
      appSecret: (await metaApp(tx, deps)).appSecret,
      verifyToken: (await verifyToken(tx, deps)).token,
    }));
  } catch {
    // Database unreachable: fall back to env without caching the failure.
    return { appSecret: deps.config.META_APP_SECRET ?? null, verifyToken: deps.config.META_WEBHOOK_VERIFY_TOKEN ?? null };
  }
  cache.set(deps, entry);
  return entry;
}

/** Call after changing the app secret or verify token so webhooks use the new value at once. */
export function invalidateWebhookSecrets(deps: Deps): void {
  cache.delete(deps);
}
