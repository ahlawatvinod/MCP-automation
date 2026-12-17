/**
 * Per-brand fixed-window limiter for WhatsApp sends, shared by every worker process via Redis.
 * Meta enforces throughput per phone number; Mikxx keeps each brand at or under its own cap
 * (platform default 20 messages/second) so one brand's burst cannot starve another's.
 */
export interface CounterStore {
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<unknown>;
}

export interface LimitDecision {
  allowed: boolean;
  /** When not allowed: milliseconds until the next window opens. */
  retryInMs: number;
}

export class BrandRateLimiter {
  constructor(
    private store: CounterStore,
    private windowMs = 1000,
    private now: () => number = Date.now,
  ) {}

  async take(brandId: string, perWindow: number): Promise<LimitDecision> {
    const t = this.now();
    const window = Math.floor(t / this.windowMs);
    const key = `mikxx:rl:outbound:${brandId}:${window}`;
    const n = await this.store.incr(key);
    if (n === 1) await this.store.pexpire(key, this.windowMs * 2);
    if (n <= Math.max(1, perWindow)) return { allowed: true, retryInMs: 0 };
    const untilNext = (window + 1) * this.windowMs - t;
    // Spread retried jobs across the next window instead of stampeding at its start.
    return { allowed: false, retryInMs: untilNext + Math.floor(Math.random() * this.windowMs) };
  }
}

/** In-memory store for tests and single-process development. */
export class MemoryCounterStore implements CounterStore {
  counts = new Map<string, number>();
  async incr(key: string) {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }
  async pexpire() {
    return 1;
  }
}
