import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";

/**
 * One Anthropic client per API key, keyed by a SHA-256 hash of the key (never the key).
 * When a brand's resolved key changes (rotation, or a switch between brand/platform/env key)
 * the client for the previous key is dropped unless another brand still uses it.
 */
export type ClientFactory = (apiKey: string) => Anthropic;

export interface ClientCacheOptions {
  timeoutMs: number;
  maxRetries?: number;
  factory?: ClientFactory;
  max?: number;
}

export function keyHash(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export class AnthropicClientCache {
  private clients = new Map<string, Anthropic>();
  private brandKey = new Map<string, string>();
  private factory: ClientFactory;
  constructor(private o: ClientCacheOptions) {
    // SDK retries 429/5xx/connection errors with backoff; the timeout bounds each attempt.
    this.factory = o.factory ?? ((apiKey) => new Anthropic({ apiKey, timeout: o.timeoutMs, maxRetries: o.maxRetries ?? 2 }));
  }

  get(apiKey: string, brandId?: string): Anthropic {
    const h = keyHash(apiKey);
    if (brandId) {
      const prev = this.brandKey.get(brandId);
      if (prev && prev !== h) {
        this.brandKey.set(brandId, h);
        if (![...this.brandKey.values()].includes(prev)) this.clients.delete(prev);
      } else if (!prev) this.brandKey.set(brandId, h);
    }
    let c = this.clients.get(h);
    if (!c) {
      c = this.factory(apiKey);
      this.clients.set(h, c);
      const limit = this.o.max ?? 200;
      if (this.clients.size > limit) {
        const oldest = this.clients.keys().next().value;
        if (oldest && oldest !== h) this.clients.delete(oldest);
      }
    }
    return c;
  }

  /** Drop the client for a key, e.g. after a 401 or a credential rotation. */
  invalidate(apiKey: string): void {
    const h = keyHash(apiKey);
    this.clients.delete(h);
    for (const [b, k] of this.brandKey) if (k === h) this.brandKey.delete(b);
  }

  get size(): number {
    return this.clients.size;
  }
}
