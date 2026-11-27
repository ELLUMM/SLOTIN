/**
 * In-memory JobEscrow reads for posting tests: jobs created like createJob (FUNDED, events with log
 * positions), hiring offers, receipts with JobCreated events, chain time. Real-chain tests: test/chain.
 */
import { hexlify, randomBytes, getAddress } from "ethers";
import type { JobChain, JobCreatedEvent, JobReceipt, OnchainJob } from "../src/chain/jobs.ts";

const ZERO = "0x0000000000000000000000000000000000000000";

export class FakeJobChain implements JobChain {
  readonly escrow = getAddress(hexlify(randomBytes(20)));
  readonly chainId = 31337;
  time = BigInt(Math.floor(Date.now() / 1000));
  private next = 1n;
  readonly jobs = new Map<bigint, OnchainJob>();
  readonly receipts = new Map<string, JobReceipt>();

  async getJob(jobId: bigint) {
    const j = this.jobs.get(jobId);
    return j ? { ...j } : { employer: ZERO, worker: ZERO, status: "NONE" as const, workCategoryCode: 0, wage: 0n, workStart: 0n, workEnd: 0n, termsHash: "0x" + "0".repeat(64), offerNonce: 0 };
  }
  async receipt(txHash: string) {
    return this.receipts.get(txHash.toLowerCase()) ?? null;
  }
  async latestBlockTime() {
    return this.time;
  }

  /** One transaction creating the given jobs (several = a forwarder batch); `foreign` events come from another contract and are not included. */
  createJobs(employer: string, specs: { wage: bigint | string; workStart: bigint | string; workEnd: bigint | string; workCategoryCode: number; termsHash: string }[], opts: { status?: number; confirmations?: number } = {}) {
    const hash = hexlify(randomBytes(32)).toLowerCase();
    const events: JobCreatedEvent[] = [];
    if ((opts.status ?? 1) === 1) {
      specs.forEach((s, i) => {
        const jobId = this.next++;
        const job: OnchainJob = { employer: getAddress(employer), worker: ZERO, status: "FUNDED", workCategoryCode: s.workCategoryCode, wage: BigInt(s.wage), workStart: BigInt(s.workStart), workEnd: BigInt(s.workEnd), termsHash: s.termsHash.toLowerCase(), offerNonce: 0 };
        this.jobs.set(jobId, job);
        events.push({ logIndex: i * 2 + 1, jobId, employer: job.employer, workCategoryCode: job.workCategoryCode, wage: job.wage, workStart: job.workStart, workEnd: job.workEnd, termsHash: job.termsHash });
      });
    }
    this.receipts.set(hash, { status: opts.status ?? 1, confirmations: opts.confirmations ?? 1, jobsCreated: events });
    return { hash, jobIds: events.map((e) => e.jobId) };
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
};
