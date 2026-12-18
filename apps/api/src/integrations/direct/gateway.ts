import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import nodemailer from "nodemailer";
import type { ConnectorGateway, EmailMessage, HttpMethod, HttpResult, SmtpSettings } from "../../deps.ts";

/**
 * Real network calls for the direct connectors (custom webhooks, website APIs, SMTP, Telegram).
 *
 * Every destination is chosen by a brand admin, so the gateway treats it as untrusted:
 *  - only https:// URLs; redirects are not followed (a 3xx is returned as the result);
 *  - the host is resolved once and every address must be public (no loopback, private,
 *    link-local, CGNAT, multicast or reserved ranges), and the connection goes to that
 *    checked address, so a DNS answer cannot change between the check and the connect;
 *  - SMTP connects to the checked address with the hostname kept for TLS validation;
 *  - bodies are capped, calls time out, and errors never contain tokens or passwords.
 */

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["64:ff9b::", 96], ["100::", 64],
] as const) BLOCKED.addSubnet(net, bits, "ipv6");

export class DestinationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DestinationRefused";
  }
}

/** True when the address may be connected to (public unicast). */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return isPublicAddress(mapped[1]!);
    return !BLOCKED.check(ip, "ipv6");
  }
  return !BLOCKED.check(ip, "ipv4");
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Resolves a host and returns one checked public address, or throws DestinationRefused. */
export async function resolvePublic(host: string, resolve: Resolver = systemResolver): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (/^localhost$/i.test(bare) || /\.(localhost|local|internal)$/i.test(bare)) throw new DestinationRefused(`Host ${bare} is not public`);
  let addrs: { address: string; family: number }[];
  if (isIP(bare)) addrs = [{ address: bare, family: isIP(bare) }];
  else {
    try {
      addrs = await resolve(bare);
    } catch {
      throw new DestinationRefused(`Host ${bare} could not be resolved`);
    }
  }
  if (addrs.length === 0) throw new DestinationRefused(`Host ${bare} has no address`);
  // Every answer must be public: otherwise a round-robin answer could reach an internal host.
  const bad = addrs.find((a) => !isPublicAddress(a.address));
  if (bad) throw new DestinationRefused(`Host ${bare} resolves to a non-public address`);
  return { address: addrs[0]!.address, family: addrs[0]!.family === 6 ? 6 : 4 };
}

/** Checks a URL a brand admin entered: https, no credentials in it, standard form. */
export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DestinationRefused("Not a valid URL");
  }
  if (u.protocol !== "https:") throw new DestinationRefused("Only https:// URLs are allowed");
  if (u.username || u.password) throw new DestinationRefused("Put credentials in the connector secret, not in the URL");
  return u;
}

export interface DirectGatewayOptions {
  timeoutMs?: number;
  resolve?: Resolver;
  telegramBaseUrl?: string;
}

const MAX_BODY = 64 * 1024;

export class DirectConnectorGateway implements ConnectorGateway {
  private timeoutMs: number;
  private resolve: Resolver;
  private telegramBase: string;
  constructor(o: DirectGatewayOptions = {}) {
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.resolve = o.resolve ?? systemResolver;
    this.telegramBase = (o.telegramBaseUrl ?? "https://api.telegram.org").replace(/\/$/, "");
  }

  async httpRequest(method: HttpMethod, url: string, headers: Record<string, string>, body?: string): Promise<HttpResult> {
    const u = checkUrl(url);
    const target = await resolvePublic(u.hostname, this.resolve);
    // The connection uses the checked address; the hostname stays for SNI and certificate checks.
    const pinned: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: target.address, family: target.family }]);
      else cb(null, target.address, target.family);
    };
    return new Promise<HttpResult>((resolve, reject) => {
      const req = httpsRequest(
        u,
        {
          method,
          headers: { "user-agent": "mikxx-connectors/1", ...(body !== undefined ? { "content-length": Buffer.byteLength(body).toString() } : {}), ...headers },
          lookup: pinned,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size <= MAX_BODY) chunks.push(c);
            else res.destroy();
          });
          const done = () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8").slice(0, MAX_BODY), headers: flat(res.headers) });
          res.on("close", done);
          res.on("error", done);
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out after ${this.timeoutMs} ms`)));
      req.on("error", (e) => reject(new Error(`Request to ${u.hostname} failed: ${e.message}`)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  private async transport(s: SmtpSettings) {
    const target = await resolvePublic(s.host, this.resolve);
    return nodemailer.createTransport({
      host: target.address,
      port: s.port,
      secure: s.secure,
      requireTLS: !s.secure,
      auth: { user: s.username, pass: s.password },
      tls: { servername: s.host, minVersion: "TLSv1.2" },
      connectionTimeout: this.timeoutMs,
      greetingTimeout: this.timeoutMs,
      socketTimeout: this.timeoutMs * 2,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async smtpVerify(s: SmtpSettings): Promise<{ ok: true }> {
    const t = await this.transport(s);
    try {
      await t.verify();
      return { ok: true };
    } catch (e) {
      throw smtpError(e, s);
    } finally {
      t.close();
    }
  }

  async smtpSend(s: SmtpSettings, m: EmailMessage): Promise<{ messageId: string; accepted: number; rejected: number }> {
    const t = await this.transport(s);
    try {
      const info = await t.sendMail({ from: m.from, to: m.to, subject: m.subject, text: m.text, disableFileAccess: true, disableUrlAccess: true });
      return { messageId: String(info.messageId ?? ""), accepted: (info.accepted ?? []).length, rejected: (info.rejected ?? []).length };
    } catch (e) {
      throw smtpError(e, s);
    } finally {
      t.close();
    }
  }

  async telegram(token: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!/^[A-Za-z]{3,40}$/.test(method)) throw new Error("Invalid Telegram method");
    let r: HttpResult;
    try {
      // The token is part of the path, so the URL never appears in an error message.
      r = await this.httpRequest("POST", `${this.telegramBase}/bot${token}/${method}`, { "content-type": "application/json" }, JSON.stringify(params));
    } catch (e) {
      throw new TelegramError(scrub((e as Error).message, [token]), 0, null);
    }
    let parsed: { ok?: boolean; result?: unknown; description?: string; error_code?: number } = {};
    try {
      parsed = JSON.parse(r.body);
    } catch {
      /* non-JSON answer */
    }
    if (r.status === 200 && parsed.ok === true) return parsed.result;
    throw new TelegramError(scrub(parsed.description ?? `HTTP ${r.status}`, [token]), r.status, parsed.error_code ?? null);
  }
}

function flat(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && k !== "set-cookie") out[k] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}

export class TelegramError extends Error {
  constructor(message: string, readonly status: number, readonly code: number | null) {
    super(message);
    this.name = "TelegramError";
  }
}

function scrub(msg: string, secrets: string[]): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out;
}

function smtpError(e: unknown, s: SmtpSettings): Error {
  const err = e as Error & { code?: string; responseCode?: number; command?: string };
  const out = new Error(scrub(err.message ?? String(e), [s.password, s.username]).slice(0, 300)) as Error & { status?: number; code?: string };
  out.name = err.code === "EAUTH" ? "SmtpAuthError" : err.code ? `Smtp${err.code}` : "SmtpError";
  if (err.responseCode) out.status = err.responseCode;
  return out;
}
