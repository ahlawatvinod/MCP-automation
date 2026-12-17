import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  generateApiKey,
  hashApiKey,
  hashPassword,
  openSecret,
  payloadHash,
  sealSecret,
  signMetaPayload,
  verifyMetaSignature,
  verifyPassword,
} from "@mikxx/core";

const master = randomBytes(32);

describe("credential vault", () => {
  it("round-trips a secret for the same brand", () => {
    const sealed = sealSecret(master, "brand-a", "EAAG-secret-token-1234");
    expect(sealed.ciphertext.toString()).not.toContain("EAAG");
    expect(openSecret(master, "brand-a", sealed)).toBe("EAAG-secret-token-1234");
    expect(sealed.fingerprint).toMatch(/^…1234 \([0-9a-f]{8}\)$/);
  });
  it("cannot be opened with another brand's context or a tampered ciphertext", () => {
    const sealed = sealSecret(master, "brand-a", "secret");
    expect(() => openSecret(master, "brand-b", sealed)).toThrow();
    const bad = { ...sealed, ciphertext: Buffer.from(sealed.ciphertext.map((b) => b ^ 1)) };
    expect(() => openSecret(master, "brand-a", bad)).toThrow();
  });
});

describe("Meta webhook signatures", () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  it("accepts a correct signature and rejects others", () => {
    const sig = signMetaPayload(body, "app-secret");
    expect(verifyMetaSignature(body, sig, "app-secret")).toBe(true);
    expect(verifyMetaSignature(body, sig, "other-secret")).toBe(false);
    expect(verifyMetaSignature(Buffer.from(body.toString() + " "), sig, "app-secret")).toBe(false);
    expect(verifyMetaSignature(body, undefined, "app-secret")).toBe(false);
    expect(verifyMetaSignature(body, "sha256=zz", "app-secret")).toBe(false);
  });
});

describe("payload hashing", () => {
  it("is independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe('{"a":{"c":[3,{"e":2,"f":1}],"d":2},"b":1}');
    expect(payloadHash({ x: 1, y: 2 })).toBe(payloadHash({ y: 2, x: 1 }));
    expect(payloadHash({ x: 1 })).not.toBe(payloadHash({ x: 2 }));
  });
});

describe("keys and passwords", () => {
  it("generates prefixed API keys stored only as hashes", () => {
    const k = generateApiKey("mcp");
    expect(k.key.startsWith(k.prefix)).toBe(true);
    expect(k.hash).toBe(hashApiKey(k.key));
    expect(k.hash).not.toContain(k.key);
  });
  it("hashes passwords with scrypt and enforces length", () => {
    const h = hashPassword("a-long-enough-password");
    expect(verifyPassword("a-long-enough-password", h)).toBe(true);
    expect(verifyPassword("wrong-password-here", h)).toBe(false);
    expect(() => hashPassword("short")).toThrow();
  });
});
