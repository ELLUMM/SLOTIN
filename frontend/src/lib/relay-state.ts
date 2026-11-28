/**
 * Browser-independent helpers of gas sponsoring (DECISIONS.md §16 F), kept free of DOM / MetaMask so the
 * backend test runner can exercise them:
 *   - signatureDeadline: the later of the latest block time and the current time, plus the validity. Only
 *     for relay signature deadlines; job state is always judged by chain time, and the forwarder still
 *     judges the deadline by block.timestamp.
 *   - waitForBlock: after a sponsored transaction, wait (bounded, retrying on read errors) until the
 *     wallet's provider has seen the receipt's block, so the next reads show the new state. Never throws:
 *     a refresh delay is not a transaction failure and nothing is re-sent.
 *   - AccountScopedCache: per-account cache whose results from an older account / session are dropped.
 */

/**
 * Whether the screens offer the sponsored faucet to this role: workers and employers only. Admin accounts
 * are never gas-sponsored (the backend refuses them as well, DECISIONS.md §16 2026-11-28).
 */
export function faucetOffered(role: string | undefined): boolean {
  return role === "WORKER" || role === "EMPLOYER";
}

/** Unix seconds: max(latest block time, now) + ttl. */
export function signatureDeadline(latestBlockTime: number, nowMs: number, ttlSeconds: number): bigint {
  const now = Math.floor(nowMs / 1000);
  return BigInt(Math.max(latestBlockTime, now) + ttlSeconds);
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** true once getBlockNumber() >= target; false after the timeout (read errors are retried). */
export async function waitForBlock(getBlockNumber: () => Promise<number>, target: number, opts: WaitOptions = {}): Promise<boolean> {
  const timeout = opts.timeoutMs ?? 20_000;
  const interval = opts.intervalMs ?? 1_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const end = now() + timeout;
  for (;;) {
    try {
      if ((await getBlockNumber()) >= target) return true;
    } catch {
      /* provider hiccup: retry until the timeout */
    }
    if (now() >= end) return false;
    await sleep(interval);
  }
}

/**
 * Cache of one value per account key (e.g. "userId:wallet"). reset() (logout, account or wallet switch)
 * drops everything; a load that started for an older key or before a reset never becomes the current value.
 */
export class AccountScopedCache<T> {
  private key: string | null = null;
  private generation = 0;
  private value: { key: string; generation: number; promise: Promise<T> } | null = null;
  private readonly listeners = new Set<() => void>();

  /** The value for `key` (cached unless `refresh`); resolves to null when it became stale meanwhile. */
  async load(key: string, loader: () => Promise<T>, refresh = false): Promise<T | null> {
    if (this.key !== key) this.reset(key);
    const generation = this.generation;
    if (refresh || this.value === null || this.value.generation !== generation) {
      const promise = loader();
      this.value = { key, generation, promise };
      promise.catch(() => {
        if (this.value?.promise === promise) this.value = null;
      });
    }
    const v = await this.value!.promise;
    return this.isCurrent(key, generation) ? v : null;
  }

  isCurrent(key: string, generation = this.generation): boolean {
    return this.key === key && this.generation === generation;
  }

  /** Forget everything (optionally switching to `key`). Pending loads become stale. */
  reset(key: string | null = null): void {
    this.key = key;
    this.generation += 1;
    this.value = null;
  }

  /** Listeners are told to reload (e.g. after a sponsored request changed the usage). */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(): void {
    for (const fn of this.listeners) fn();
  }
}

/** Key of a forwarder nonce: the same wallet has separate nonces per chain and per Forwarder contract. */
export function nonceKey(chainId: number, forwarder: string, wallet: string): string {
  return `${chainId}:${forwarder.toLowerCase()}:${wallet.toLowerCase()}`;
}

/**
 * Lowest forwarder nonce the next signature may use, per nonceKey: after a sponsored request succeeded with
 * nonce n, the next one is at least n + 1. A wallet provider that has not caught up with the latest block
 * still reports n; signing with it would be refused (RELAY_INVALID_SIGNATURE), so the caller waits until the
 * provider reports at least the floor — or stops before asking for a signature. Only a lower bound: the
 * contract's nonce (read through the provider) stays the value that is signed.
 */
export class NonceFloor {
  private readonly floors = new Map<string, bigint>();
  /** a request signed with `used` succeeded on-chain */
  record(key: string, used: bigint | string): void {
    const next = BigInt(used) + 1n;
    if (next > (this.floors.get(key) ?? 0n)) this.floors.set(key, next);
  }
  floor(key: string): bigint {
    return this.floors.get(key) ?? 0n;
  }
  reset(): void {
    this.floors.clear();
  }
}

/** Reads the nonce until it is at least `floor`; the value read, or null after the timeout (read errors retried). */
export async function waitForNonce(read: () => Promise<bigint>, floor: bigint, opts: WaitOptions = {}): Promise<bigint | null> {
  const timeout = opts.timeoutMs ?? 20_000;
  const interval = opts.intervalMs ?? 1_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const end = now() + timeout;
  for (;;) {
    try {
      const n = await read();
      if (n >= floor) return n;
    } catch {
      /* provider hiccup: retry until the timeout */
    }
    if (now() >= end) return null;
    await sleep(interval);
  }
}
