/**
 * Simple in-memory fixed-window counters (stage 8): no Redis or external store. Counts are lost on a
 * server restart (documented MVP limitation). Expired windows are swept regularly so memory does not
 * grow without bound.
 */
export class WindowCounter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private nextSweep = 0;

  /**
   * @param limit    allowed events per key and window
   * @param windowMs window length in milliseconds
   * @param now      clock in milliseconds (server time; injected by tests)
   */
  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  private current(key: string, t: number) {
    const w = this.windows.get(key);
    return w !== undefined && w.resetAt > t ? w : undefined;
  }

  private sweep(t: number) {
    if (t < this.nextSweep) return;
    for (const [key, w] of this.windows) if (w.resetAt <= t) this.windows.delete(key);
    this.nextSweep = t + this.windowMs;
  }

  /** Seconds until `key` may act again, or 0 if it is under the limit. Does not count. */
  blockedFor(key: string): number {
    const t = this.now();
    const w = this.current(key, t);
    return w !== undefined && w.count >= this.limit ? Math.ceil((w.resetAt - t) / 1000) : 0;
  }

  /** Counts one event for `key`. */
  record(key: string): void {
    const t = this.now();
    this.sweep(t);
    const w = this.current(key, t);
    if (w === undefined) this.windows.set(key, { count: 1, resetAt: t + this.windowMs });
    else w.count++;
  }

  /**
   * Checks and counts in one synchronous step (no await in between), so concurrent requests cannot all
   * pass the check before any of them is counted. Returns the seconds to wait (0 = counted) and a
   * release() that takes the event back, only within the same window (used for successful logins).
   */
  acquire(key: string): { wait: number; release(): void } {
    const wait = this.blockedFor(key);
    if (wait > 0) return { wait, release: () => {} };
    this.record(key);
    const w = this.windows.get(key)!;
    let released = false;
    return {
      wait: 0,
      release: () => {
        if (released || this.windows.get(key) !== w || w.resetAt <= this.now()) return;
        released = true;
        w.count--;
      },
    };
  }

  /** Counts one event; returns the seconds to wait when the limit was already reached (not counted then). */
  hit(key: string): number {
    const wait = this.blockedFor(key);
    if (wait === 0) this.record(key);
    return wait;
  }

  /** Number of tracked keys (tests check that expired windows are removed). */
  get size(): number {
    return this.windows.size;
  }
}
