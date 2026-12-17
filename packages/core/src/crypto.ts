import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * Credential vault crypto. Each brand gets its own data key derived with HKDF from the
 * platform master key, so a leaked ciphertext from one brand cannot be decrypted with
 * another brand's context, and rotating the master key only needs re-encryption.
 */
export interface SealedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
  fingerprint: string;
}

export function parseMasterKey(raw: string | undefined): Buffer {
  if (!raw) throw new Error("MIKXX_MASTER_KEY is not set");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("MIKXX_MASTER_KEY must be 32 bytes, base64-encoded");
  return key;
}

function brandKey(master: Buffer, brandId: string, keyVersion: number): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.from(brandId), Buffer.from(`mikxx-credential-v${keyVersion}`), 32));
}

export function fingerprintSecret(plaintext: string): string {
  const digest = createHash("sha256").update(plaintext).digest("hex").slice(0, 8);
  return `…${plaintext.slice(-4)} (${digest})`;
}

export function sealSecret(master: Buffer, brandId: string, plaintext: string, keyVersion = 1): SealedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", brandKey(master, brandId, keyVersion), iv);
  cipher.setAAD(Buffer.from(brandId));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion, fingerprint: fingerprintSecret(plaintext) };
}

export function openSecret(master: Buffer, brandId: string, sealed: Omit<SealedSecret, "fingerprint">): string {
  const decipher = createDecipheriv("aes-256-gcm", brandKey(master, brandId, sealed.keyVersion), sealed.iv);
  decipher.setAAD(Buffer.from(brandId));
  decipher.setAuthTag(sealed.authTag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
}

/** API keys: shown once at creation, stored only as a SHA-256 hash. */
export function generateApiKey(kind: "mcp" | "n8n" | "service"): { key: string; prefix: string; hash: string } {
  const prefix = `mkx_${kind}_${randomBytes(3).toString("hex")}`;
  const key = `${prefix}_${randomBytes(24).toString("base64url")}`;
  return { key, prefix, hash: hashApiKey(key) };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Meta signs webhook bodies with HMAC-SHA256 of the raw body using the app secret. */
export function verifyMetaSignature(rawBody: Buffer | string, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  let given: Buffer;
  try {
    given = Buffer.from(header.slice("sha256=".length), "hex");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function signMetaPayload(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

/** Deterministic JSON (sorted keys) so the same payload always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function payloadHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Password hashing with scrypt (no native dependency). Format: scrypt$N$r$p$salt$hash */
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;

export function hashPassword(password: string): string {
  if (password.length < 12) throw new Error("Password must be at least 12 characters");
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, "base64");
  const actual = scryptSync(password, Buffer.from(saltB64, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return timingSafeEqual(actual, expected);
}
