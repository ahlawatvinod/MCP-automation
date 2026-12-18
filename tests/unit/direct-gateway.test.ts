import { describe, expect, it } from "vitest";
import { DestinationRefused, DirectConnectorGateway, TelegramError, checkUrl, isPublicAddress, resolvePublic } from "../../apps/api/src/integrations/direct/gateway.ts";
import { maskChat, maskEmail, maskUrl, sign, telegramWebhookSecret, verifySignature } from "../../apps/api/src/services/direct-connectors.ts";

/** The direct connectors reach addresses a brand admin typed in, so internal ones are refused. */
describe("destination guard", () => {
  it("allows public unicast and refuses private, loopback, link-local, CGNAT and reserved addresses", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "not-an-ip"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("checks every DNS answer, not just the first", async () => {
    const fake = (addrs: string[]) => async () => addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    await expect(resolvePublic("ok.example", fake(["93.184.216.34"]))).resolves.toEqual({ address: "93.184.216.34", family: 4 });
    await expect(resolvePublic("mixed.example", fake(["93.184.216.34", "10.0.0.1"]))).rejects.toBeInstanceOf(DestinationRefused);
    await expect(resolvePublic("meta.example", fake(["169.254.169.254"]))).rejects.toThrow(/non-public/);
    await expect(resolvePublic("localhost")).rejects.toThrow(/not public/);
    await expect(resolvePublic("db.internal")).rejects.toThrow(/not public/);
    await expect(resolvePublic("127.0.0.1")).rejects.toThrow(/non-public/);
    await expect(resolvePublic("gone.example", async () => { throw new Error("ENOTFOUND"); })).rejects.toThrow(/could not be resolved/);
  });

  it("accepts only https URLs without embedded credentials", () => {
    expect(checkUrl("https://hooks.example.com/x").hostname).toBe("hooks.example.com");
    expect(() => checkUrl("http://hooks.example.com/x")).toThrow(/https/);
    expect(() => checkUrl("https://user:pw@hooks.example.com/x")).toThrow(/credentials/);
    expect(() => checkUrl("file:///etc/passwd")).toThrow(/https/);
    expect(() => checkUrl("nonsense")).toThrow(/valid URL/);
  });

  it("refuses internal targets before connecting, and Telegram errors never contain the token", async () => {
    const gw = new DirectConnectorGateway({ resolve: async () => [{ address: "10.0.0.7", family: 4 }], telegramBaseUrl: "https://api.telegram.example" });
    await expect(gw.httpRequest("GET", "https://intranet.example/health", {})).rejects.toBeInstanceOf(DestinationRefused);
    await expect(gw.smtpVerify({ host: "mail.intranet.example", port: 465, secure: true, username: "u", password: "p" })).rejects.toBeInstanceOf(DestinationRefused);
    const token = "123456:SECRET-TOKEN-abcdef";
    const err = (await gw.telegram(token, "getMe", {}).catch((e: unknown) => e)) as TelegramError;
    expect(err).toBeInstanceOf(TelegramError);
    expect(err.message).not.toContain(token);
    await expect(gw.telegram(token, "../../x", {})).rejects.toThrow(/Invalid Telegram method/);
  });
});

describe("signatures and masking", () => {
  const now = new Date("2026-12-18T10:00:00Z");
  const ts = Math.floor(now.getTime() / 1000);
  it("signs timestamp + body and verifies within five minutes only", () => {
    const body = '{"a":1}';
    const sig = sign("secret-123456", ts, body);
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(verifySignature("secret-123456", String(ts), body, sig, now)).toBe("ok");
    expect(verifySignature("secret-123456", String(ts), Buffer.from(body), sig, now)).toBe("ok");
    expect(verifySignature("secret-123456", String(ts), '{"a":2}', sig, now)).toBe("bad");
    expect(verifySignature("other-secret", String(ts), body, sig, now)).toBe("bad");
    expect(verifySignature("secret-123456", String(ts - 301), body, sign("secret-123456", ts - 301, body), now)).toBe("stale");
    expect(verifySignature("secret-123456", undefined, body, sig, now)).toBe("missing");
    expect(verifySignature("secret-123456", "12ab", body, sig, now)).toBe("missing");
  });

  it("derives a per-brand Telegram secret in Telegram's allowed alphabet", () => {
    const key = Buffer.alloc(32, 7);
    const a = telegramWebhookSecret(key, "brand-a");
    expect(a).toMatch(/^[a-f0-9]{48}$/);
    expect(telegramWebhookSecret(key, "brand-b")).not.toBe(a);
    expect(telegramWebhookSecret(Buffer.alloc(32, 8), "brand-a")).not.toBe(a);
  });

  it("masks recipients and endpoints", () => {
    expect(maskEmail("alice@example.com")).toBe("a••••@example.com");
    expect(maskChat("123456789")).toBe("12•••••89");
    expect(maskChat("@mychannel")).toBe("@mychannel");
    expect(maskUrl("https://hooks.example.com/secret/path?token=x")).toBe("https://hooks.example.com/…");
  });
});
