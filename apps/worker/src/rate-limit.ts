/**
 * Per-brand fixed-window limiter for WhatsApp sends, shared by every worker process via Redis.
 * Meta enforces throughput per phone number; Mikxx keeps each brand at or under its own cap
 * (platform default 20 messages/second) so one brand's burst cannot starve another's.
 */
export interface CounterStore {
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<unknown>;
  /** Cooldown support (Redis SET key value PX ms / PTTL key). Without them cooldowns are skipped. */
  set?(key: string, value: string, mode: "PX", ms: number): Promise<unknown>;
  pttl?(key: string): Promise<number>;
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

  /** Holds the brand's outbound lane for ms (after Meta answered with a throughput limit). */
  async cooldown(brandId: string, ms: number): Promise<void> {
    if (ms > 0 && this.store.set) await this.store.set(`mikxx:rl:cooldown:${brandId}`, "1", "PX", Math.ceil(ms));
  }

  async take(brandId: string, perWindow: number): Promise<LimitDecision> {
    if (this.store.pttl) {
      const left = await this.store.pttl(`mikxx:rl:cooldown:${brandId}`);
      if (left > 0) return { allowed: false, retryInMs: left + Math.floor(Math.random() * this.windowMs) };
    }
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
  expiries = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  async incr(key: string) {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }
  async pexpire() {
    return 1;
  }
  async set(key: string, _value: string, _mode: "PX", ms: number) {
    this.expiries.set(key, this.now() + ms);
    return "OK";
  }
  async pttl(key: string) {
    const at = this.expiries.get(key);
    if (at === undefined) return -2;
    const left = at - this.now();
    return left > 0 ? left : -2;
  }
}
