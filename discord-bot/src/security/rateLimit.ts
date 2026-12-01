/**
 * 5 commands per 10 seconds per person (PRD, Keamanan: spam/iseng). Keys come from Discord user ids, which anyone can
 * mint by the thousand, so the map has a hard cap and a sweep instead of relying on lazy expiry (CLAUDE.md rule #1).
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly limit = 5,
    private readonly windowMs = 10_000,
    private readonly maxKeys = 5_000,
  ) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  /** Records one attempt; false means "too many, refuse this one" (a refused attempt is not counted). */
  hit(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    // Re-insert so Map order stays "least recently used first" for the eviction below.
    this.hits.delete(key);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= this.windowMs)) this.hits.delete(key);
    }
  }

  get size(): number {
    return this.hits.size;
  }

  stop(): void {
    clearInterval(this.sweeper);
  }
}
