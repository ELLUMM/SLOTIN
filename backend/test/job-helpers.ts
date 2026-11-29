/**
 * In-memory JobEscrow reads for posting tests: jobs created like createJob (FUNDED, events with log
 * positions), hiring offers, receipts with JobCreated events, chain time, block numbers (confirmations =
 * head - block + 1), the employer's JobCreated log scan (can be made to fail or lag) and token balances.
 * Real-chain tests: test/chain.
 */
import { hexlify, randomBytes, getAddress } from "ethers";
import type { CreatedJobLog, JobChain, JobCreatedEvent, JobReceipt, OnchainJob } from "../src/chain/jobs.ts";

const ZERO = "0x0000000000000000000000000000000000000000";

export class FakeJobChain implements JobChain {
  readonly escrow: string;
  constructor(escrow?: string) {
    this.escrow = getAddress(escrow ?? hexlify(randomBytes(20)));
  }
  readonly chainId = 31337;
  time = BigInt(Math.floor(Date.now() / 1000));
  /** latest block number */
  headNumber = 100;
  private next = 1n;
  readonly jobs = new Map<bigint, OnchainJob>();
  readonly receipts = new Map<string, Omit<JobReceipt, "confirmations">>();
  readonly logs: CreatedJobLog[] = [];
  /** log scan: "fail" = node error, "lag" = the log node has not indexed anything yet (returns no logs) */
  logMode: "ok" | "fail" | "lag" = "ok";
  /** token balances (absent = plenty) */
  readonly balances = new Map<string, bigint>();
  /** every log scan made (employer, toBlock) */
  readonly scans: { employer: string; toBlock: number; fresh: boolean }[] = [];

  async getJob(jobId: bigint) {
    const j = this.jobs.get(jobId);
    return j ? { ...j } : { employer: ZERO, worker: ZERO, status: "NONE" as const, workCategoryCode: 0, wage: 0n, workStart: 0n, workEnd: 0n, termsHash: "0x" + "0".repeat(64), offerNonce: 0 };
  }
  async receipt(txHash: string) {
    const r = this.receipts.get(txHash.toLowerCase());
    return r === undefined ? null : { ...r, confirmations: this.headNumber - r.blockNumber + 1 };
  }
  async latestBlockTime() {
    return this.time;
  }
  async head() {
    return { number: this.headNumber, timestamp: this.time };
  }
  async jobsCreatedBy(employer: string, toBlock: number, opts: { fresh?: boolean } = {}) {
    this.scans.push({ employer, toBlock, fresh: opts.fresh === true });
    if (this.logMode === "fail") throw new Error("getLogs failed");
    if (this.logMode === "lag") return [];
    return this.logs.filter((l) => l.employer.toLowerCase() === employer.toLowerCase() && l.blockNumber <= toBlock).map((l) => ({ ...l }));
  }
  async tokenBalance(owner: string) {
    return this.balances.get(owner.toLowerCase()) ?? 10n ** 30n;
  }
  /** new blocks on top */
  mine(n = 1) {
    this.headNumber += n;
  }

  /**
   * One transaction creating the given jobs (several = a forwarder batch), mined in a new block; `confirmations`
   * (default 1) places it that many blocks below the head (0 = a block the head has not reached yet).
   */
  createJobs(employer: string, specs: { wage: bigint | string; workStart: bigint | string; workEnd: bigint | string; workCategoryCode: number; termsHash: string }[], opts: { status?: number; confirmations?: number } = {}) {
    const hash = hexlify(randomBytes(32)).toLowerCase();
    this.headNumber += 1;
    const blockNumber = this.headNumber - (opts.confirmations ?? 1) + 1;
    const events: JobCreatedEvent[] = [];
    if ((opts.status ?? 1) === 1) {
      specs.forEach((s, i) => {
        const jobId = this.next++;
        const job: OnchainJob = { employer: getAddress(employer), worker: ZERO, status: "FUNDED", workCategoryCode: s.workCategoryCode, wage: BigInt(s.wage), workStart: BigInt(s.workStart), workEnd: BigInt(s.workEnd), termsHash: s.termsHash.toLowerCase(), offerNonce: 0 };
        this.jobs.set(jobId, job);
        const ev = { logIndex: i * 2 + 1, jobId, employer: job.employer, workCategoryCode: job.workCategoryCode, wage: job.wage, workStart: job.workStart, workEnd: job.workEnd, termsHash: job.termsHash };
        events.push(ev);
        this.logs.push({ ...ev, blockNumber, txHash: hash });
      });
    }
    this.receipts.set(hash, { status: opts.status ?? 1, blockNumber, jobsCreated: events });
    return { hash, jobIds: events.map((e) => e.jobId) };
  }

  setStatus(jobId: bigint, status: OnchainJob["status"]) {
    this.jobs.set(jobId, { ...this.jobs.get(jobId)!, status });
  }

  offer(jobId: bigint, worker: string) {
    const j = this.jobs.get(jobId)!;
    this.jobs.set(jobId, { ...j, worker: getAddress(worker), status: "OFFERED", offerNonce: j.offerNonce + 1 });
  }
}

/** For tests that never touch postings. */
export const unavailableJobs: JobChain = {
  escrow: ZERO,
  chainId: 31337,
  getJob: () => Promise.reject(new Error("JobEscrow not available in this test")),
  receipt: () => Promise.reject(new Error("JobEscrow not available in this test")),
  latestBlockTime: () => Promise.reject(new Error("JobEscrow not available in this test")),
  head: () => Promise.reject(new Error("JobEscrow not available in this test")),
  jobsCreatedBy: () => Promise.reject(new Error("JobEscrow not available in this test")),
  tokenBalance: () => Promise.reject(new Error("JobEscrow not available in this test")),
};
