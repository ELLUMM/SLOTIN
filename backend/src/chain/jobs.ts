/**
 * Read-only JobEscrow access for postings, applications and hiring (IMPLEMENTATION_PLAN stage 12, MVP M3).
 * Job state is read on request and never stored (DECISIONS.md §9-8). Users send JobEscrow transactions
 * directly with their own wallets (MVP: no relayer, §15.10).
 */
import { Contract, Interface, type JsonRpcProvider, type Log } from "ethers";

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
  confirmations: number;
  jobsCreated: JobCreatedEvent[];
}

export interface JobChain {
  readonly escrow: string;
  readonly chainId: number;
  getJob(jobId: bigint): Promise<OnchainJob>;
  receipt(txHash: string): Promise<JobReceipt | null>;
  latestBlockTime(): Promise<bigint>;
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

export function ethersJobChain(opts: { provider: JsonRpcProvider; escrow: string; abi: unknown[]; chainId: number }): JobChain {
  const iface = new Interface(opts.abi as never);
  const c = new Contract(opts.escrow, iface, opts.provider);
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
      return { status: r.status ?? 0, confirmations: latest - r.blockNumber + 1, jobsCreated: decodeJobsCreated(iface, opts.escrow, r.logs) };
    },
    async latestBlockTime() {
      const b = await opts.provider.getBlock("latest");
      if (b === null) throw new Error("no latest block");
      return BigInt(b.timestamp);
    },
  };
}
