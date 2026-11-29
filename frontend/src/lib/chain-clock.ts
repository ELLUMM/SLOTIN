/**
 * Chain time as SlotIn's backend sees it (GET /health: latest block number and timestamp of the backend's node).
 * JobEscrow judges time conditions by block.timestamp, and the backend's relay checks and simulation read the
 * same node, so the action buttons follow this time — not the browser clock or MetaMask's node (DECISIONS.md
 * §15.19). Rules:
 *   - gating uses the latest block time itself (read freshly, at most MAX_AGE_MS old); when it cannot be read
 *     or is too old, time-dependent actions are not offered (never decided from the browser clock)
 *   - countdowns use an estimate (latest block time + time elapsed since the read), for display only
 *   - a pre-start action is never blocked before the chain time reaches workStart; within WARN_SECONDS of it
 *     the screen warns that the transaction may be mined after the start and then be refused by the contract
 */
export interface ChainClock {
  /** latest block timestamp (s) */
  time: bigint;
  block: number;
  /** Date.now() of the read */
  readAt: number;
}

/** a read older than this is not used for gating */
export const MAX_AGE_MS = 60_000;
/** warning (never blocking) before a pre-start boundary */
export const WARN_SECONDS = 30;

let last: ChainClock | null = null;
let inflight: Promise<ChainClock> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

/** Reads the backend's chain time now (shared by concurrent callers). Throws when it cannot be read. */
export function readChainClock(): Promise<ChainClock> {
  inflight ??= (async () => {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error(`체인 시각 조회 실패 (HTTP ${res.status})`);
      const h = (await res.json()) as { chainTime: string; latestBlock: number };
      last = { time: BigInt(h.chainTime), block: h.latestBlock, readAt: Date.now() };
      return last;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The last read if it is recent enough for gating, else null. */
export function freshChainClock(nowMs = Date.now()): ChainClock | null {
  return last !== null && nowMs - last.readAt <= MAX_AGE_MS ? last : null;
}

/** Keeps the estimate current while the app is open (one read every 15 s). */
export function startChainClock(): void {
  if (timer !== null) return;
  readChainClock().catch(() => undefined); // failures leave the estimate on the browser clock (display only)
  timer = setInterval(() => void readChainClock().catch(() => undefined), 15_000);
}

/** Estimated chain time in seconds for countdowns (display only); the browser clock until a read succeeded. */
export function estimatedChainNow(nowMs = Date.now()): number {
  if (last === null) return Math.floor(nowMs / 1000);
  return Number(last.time) + Math.max(0, Math.floor((nowMs - last.readAt) / 1000));
}

/**
 * Seconds left before `boundary` when a pre-start action is offered: the smaller of the chain estimate and the
 * browser clock (the next block may come with the wall-clock time). null when not close.
 */
export function closeToBoundary(boundary: bigint, nowMs = Date.now()): number | null {
  const left = Math.min(Number(boundary) - estimatedChainNow(nowMs), Number(boundary) - Math.floor(nowMs / 1000));
  return left <= WARN_SECONDS ? Math.max(0, left) : null;
}
