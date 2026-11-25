/**
 * Blockchain time (DECISIONS.md §9-10). Signature deadlines, recruiting status, work start / end and
 * claim eligibility, and recent-work conditions are evaluated against the latest block timestamp, not
 * the server clock: on the local chain time is moved forward (72h demo) and differs from wall time.
 * When the chain time cannot be read the caller gets an error; it is never replaced by server time.
 */

export class ChainTimeUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Latest block time is unavailable", { cause });
    this.name = "ChainTimeUnavailableError";
  }
}

export interface BlockSource {
  getBlock(tag: "latest"): Promise<{ timestamp: number; number: number } | null>;
}

/** Timestamp (UTC Unix seconds) and number of the latest block. Throws ChainTimeUnavailableError. */
export async function getLatestBlockTime(provider: BlockSource): Promise<{ timestamp: bigint; blockNumber: number }> {
  let block: { timestamp: number; number: number } | null;
  try {
    block = await provider.getBlock("latest");
  } catch (e) {
    throw new ChainTimeUnavailableError(e);
  }
  if (block === null) throw new ChainTimeUnavailableError("no latest block");
  return { timestamp: BigInt(block.timestamp), blockNumber: block.number };
}

/** Deadline for a user's EIP-712 request: latest block time + TTL. */
export async function signatureDeadline(provider: BlockSource, ttlSeconds: number): Promise<bigint> {
  const { timestamp } = await getLatestBlockTime(provider);
  return timestamp + BigInt(ttlSeconds);
}
