/**
 * Read-only JobEscrow access for postings, applications and hiring (IMPLEMENTATION_PLAN stage 12, MVP M3).
 * Job state is read on request and never stored (DECISIONS.md §9-8). Users' JobEscrow transactions are
 * gas-sponsored (modules/relay); this module only reads.
 *
 * Deposit recovery (DECISIONS.md §15.19): the employer's JobCreated events are read from the JobEscrow
 * deployment block in ranges of at most `logChunkBlocks` blocks (0 = one request), like the trade history.
 * Older ranges are kept in memory per employer (this process only; lost on restart = full read again): every
 * read repeats at least the last RESCAN_BLOCKS blocks (reorgs, a log node behind the head) and a failed range
 * changes nothing (the error is thrown). The cache is a performance aid only: `fresh` reads everything from the
 * deployment block again and is used for every decision that allows a new deposit.
 */
import { Contract, getAddress, Interface, type JsonRpcProvider, type Log, zeroPadValue } from "ethers";
import { blockRanges } from "../../../shared/history/aggregate.js";

export const JobStatus = ["NONE", "FUNDED", "OFFERED", "HIRED", "DISPUTED", "PAID", "CANCELLED", "REFUNDED"] as const;
export type JobStatusName = (typeof JobStatus)[number];

export interface OnchainJob {
  employer: string;
  worker: string;
  status: JobStatusName;
  workCategoryCode: number;
  wage: bigint;
  workStart: bigint;
  workEnd: bigint;
  termsHash: string;
  offerNonce: number;
}

/** One JobCreated event of the escrow (log position kept: one transaction may create several jobs). */
export interface JobCreatedEvent {
  logIndex: number;
  jobId: bigint;
  employer: string;
  workCategoryCode: number;
  wage: bigint;
  workStart: bigint;
  workEnd: bigint;
  termsHash: string;
}

export interface JobReceipt {
  status: number;
  /** latest block number - receipt block + 1 (eth_blockNumber read directly, no provider cache) */
  confirmations: number;
  blockNumber: number;
  jobsCreated: JobCreatedEvent[];
}

/** A JobCreated event found by a log query (block and transaction kept for confirmations and display). */
export interface CreatedJobLog extends JobCreatedEvent {
  blockNumber: number;
  txHash: string;
}

export interface ChainHead {
  number: number;
  timestamp: bigint;
}

export interface JobChain {
  readonly escrow: string;
  readonly chainId: number;
  getJob(jobId: bigint): Promise<OnchainJob>;
  receipt(txHash: string): Promise<JobReceipt | null>;
  latestBlockTime(): Promise<bigint>;
  /** number and timestamp of the latest block (one read) */
  head(): Promise<ChainHead>;
  /**
   * every JobCreated event of `employer` (indexed topic) in [deployBlock, toBlock]; a failed range throws.
   * `fresh`: ignore remembered ranges and read all of them again (deposit decisions).
   */
  jobsCreatedBy(employer: string, toBlock: number, opts?: { fresh?: boolean }): Promise<CreatedJobLog[]>;
  /** MockToken.balanceOf(owner) at the latest block */
  tokenBalance(owner: string): Promise<bigint>;
}

export function decodeJobsCreated(iface: Interface, escrow: string, logs: readonly Pick<Log, "address" | "topics" | "data" | "index">[]): JobCreatedEvent[] {
  const out: JobCreatedEvent[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== escrow.toLowerCase()) continue; // the same event shape from another contract does not count
    let parsed;
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (parsed === null || parsed.name !== "JobCreated") continue;
    out.push({
      logIndex: log.index,
      jobId: parsed.args.jobId as bigint,
      employer: parsed.args.employer as string,
      workCategoryCode: Number(parsed.args.workCategoryCode),
      wage: parsed.args.wage as bigint,
      workStart: parsed.args.workStart as bigint,
      workEnd: parsed.args.workEnd as bigint,
      termsHash: (parsed.args.termsHash as string).toLowerCase(),
    });
  }
  return out;
}

/** blocks read again on every JobCreated query (at least one log range) */
export const RESCAN_BLOCKS = 2000;

export function ethersJobChain(opts: { provider: JsonRpcProvider; escrow: string; abi: unknown[]; chainId: number; token: string; deployBlock?: number; logChunkBlocks?: number }): JobChain {
  const iface = new Interface(opts.abi as never);
  const c = new Contract(opts.escrow, iface, opts.provider);
  const token = new Contract(opts.token, ["function balanceOf(address owner) view returns (uint256)"], opts.provider);
  const createdTopic = iface.getEvent("JobCreated")!.topicHash;
  const createdCache = new Map<string, { upTo: number; logs: CreatedJobLog[] }>();
  const deployBlock = opts.deployBlock ?? 0;
  const rescan = Math.max(RESCAN_BLOCKS, opts.logChunkBlocks ?? 0);
  return {
    escrow: opts.escrow,
    chainId: opts.chainId,
    async getJob(jobId) {
      const j = await c.getFunction("getJob")(jobId);
      return {
        employer: j.employer,
        worker: j.worker,
        status: JobStatus[Number(j.status)] ?? "NONE",
        workCategoryCode: Number(j.workCategoryCode),
        wage: j.wage,
        workStart: j.workStart,
        workEnd: j.workEnd,
        termsHash: (j.termsHash as string).toLowerCase(),
        offerNonce: Number(j.offerNonce),
      };
    },
    async receipt(txHash) {
      const r = await opts.provider.getTransactionReceipt(txHash);
      if (r === null) return null;
      const latest = Number(await opts.provider.send("eth_blockNumber", []));
      return { status: r.status ?? 0, confirmations: latest - r.blockNumber + 1, blockNumber: r.blockNumber, jobsCreated: decodeJobsCreated(iface, opts.escrow, r.logs) };
    },
    async latestBlockTime() {
      const b = await opts.provider.getBlock("latest");
      if (b === null) throw new Error("no latest block");
      return BigInt(b.timestamp);
    },
    async head() {
      // read directly: the provider may answer getBlock("latest") from a short request cache (an older block)
      const b = (await opts.provider.send("eth_getBlockByNumber", ["latest", false])) as { number: string; timestamp: string } | null;
      if (b === null) throw new Error("no latest block");
      return { number: Number(b.number), timestamp: BigInt(b.timestamp) };
    },
    async jobsCreatedBy(employer, toBlock, o = {}) {
      const key = getAddress(employer);
      const cached = o.fresh === true ? undefined : createdCache.get(key);
      const from = cached === undefined ? deployBlock : Math.max(deployBlock, Math.min(cached.upTo, toBlock) - rescan + 1);
      const fresh: CreatedJobLog[] = [];
      const topics = [createdTopic, null, zeroPadValue(key, 32).toLowerCase()];
      for (const [fromBlock, to] of blockRanges(from, toBlock, opts.logChunkBlocks ?? 0)) {
        const logs = await opts.provider.getLogs({ address: opts.escrow, topics, fromBlock, toBlock: to });
        for (const l of logs) {
          for (const ev of decodeJobsCreated(iface, opts.escrow, [l])) fresh.push({ ...ev, blockNumber: l.blockNumber, txHash: l.transactionHash.toLowerCase() });
        }
      }
      const all = [...(cached?.logs.filter((l) => l.blockNumber < from) ?? []), ...fresh];
      createdCache.set(key, { upTo: toBlock, logs: all });
      return all.map((l) => ({ ...l }));
    },
    tokenBalance: (owner) => token.getFunction("balanceOf")(owner) as Promise<bigint>,
  };
}
