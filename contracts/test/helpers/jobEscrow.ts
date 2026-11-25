import { network } from "hardhat";

// One shared in-process network for all JobEscrow test files; loadFixture snapshots it per test.
export const { ethers, networkHelpers } = await network.create();

export const Status = {
  NONE: 0n,
  FUNDED: 1n,
  OFFERED: 2n,
  HIRED: 3n,
  DISPUTED: 4n,
  PAID: 5n,
  CANCELLED: 6n,
  REFUNDED: 7n,
} as const;

export const CompletionType = {
  NONE: 0n,
  NORMAL: 1n,
  TIMEOUT: 2n,
  DISPUTE_PAID: 3n,
  DISPUTE_REFUNDED: 4n,
  CANCELLED_BY_EMPLOYER: 5n,
  EXPIRED: 6n,
  CANCELLED_MUTUAL: 7n,
} as const;

export const SettlementOutcome = {
  NONE: 0n,
  PAY_WORKER: 1n,
  REFUND_EMPLOYER: 2n,
} as const;

export const HOUR = 3600n;
export const DISPUTE_WINDOW = 72n * HOUR;
export const WAGE = ethers.parseUnits("100", 18);

/** Work category codes (JobEscrow.MAX_WORK_CATEGORY_CODE = 5). */
export const WorkCategory = {
  NONE: 0n,
  CAFE: 1n,
  RESTAURANT: 2n,
  CONVENIENCE_STORE: 3n,
  GENERAL_RETAIL: 4n,
  OTHER: 5n,
} as const;
export const MAX_WORK_CATEGORY_CODE = 5n;

/** Stand-in for the hash of a job's canonical off-chain terms (the contract only requires non-zero). */
export const TERMS_HASH = ethers.id("slotin test terms v1");

/** workEnd + 72h: approval is allowed before it, the timeout claim at or after it. */
export function deadlineOf(job: { workEnd: bigint }) {
  return job.workEnd + DISPUTE_WINDOW;
}

const UNSETTLED = new Set<bigint>([Status.FUNDED, Status.OFFERED, Status.HIRED, Status.DISPUTED]);

/** EIP-712 domain name of the SlotIn forwarder (OpenZeppelin ERC2771Forwarder, version "1"). */
export const FORWARDER_NAME = "SlotInForwarder";

/**
 * ERC2771Forwarder + MockToken + JobEscrow (both trusting the forwarder), two approved employers with
 * 1,000 SLOT each and max allowance. `relayer` only pays gas; it holds no role.
 */
export async function deployEscrowFixture() {
  const [admin, employer, worker, worker2, outsider, employer2, relayer] = await ethers.getSigners();

  const forwarder = await ethers.deployContract("ERC2771Forwarder", [FORWARDER_NAME]);
  const forwarderAddress = await forwarder.getAddress();
  const token = await ethers.deployContract("MockToken", [forwarderAddress]);
  const escrow = await ethers.deployContract("JobEscrow", [await token.getAddress(), forwarderAddress]);
  const escrowAddress = await escrow.getAddress();

  await escrow.connect(admin).grantEmployer(employer.address);
  await escrow.connect(admin).grantEmployer(employer2.address);

  for (const signer of [employer, employer2]) {
    await token.connect(signer).faucet();
    await token.connect(signer).approve(escrowAddress, ethers.MaxUint256);
  }

  return {
    token,
    escrow,
    escrowAddress,
    forwarder,
    forwarderAddress,
    admin,
    employer,
    worker,
    worker2,
    outsider,
    employer2,
    relayer,
  };
}

type Fixture = Awaited<ReturnType<typeof deployEscrowFixture>>;
export type Escrow = Fixture["escrow"];
export type Signer = Fixture["employer"];

/** Work schedule relative to the latest block time. */
export async function schedule(startInHours = 24n, durationHours = 8n) {
  const now = BigInt(await networkHelpers.time.latest());
  const workStart = now + startInHours * HOUR;
  const workEnd = workStart + durationHours * HOUR;
  return { workStart, workEnd };
}

export interface JobOptions {
  wage?: bigint;
  startInHours?: bigint;
  durationHours?: bigint;
  workCategoryCode?: bigint;
  termsHash?: string;
}

/** Creates a job from `employer` and returns its id, schedule, work category and terms hash. */
export async function createJob(
  escrow: Escrow,
  employer: Signer,
  {
    wage = WAGE,
    startInHours = 24n,
    durationHours = 8n,
    workCategoryCode = WorkCategory.CAFE,
    termsHash = TERMS_HASH,
  }: JobOptions = {},
) {
  const { workStart, workEnd } = await schedule(startInHours, durationHours);
  const jobId = await escrow.nextJobId();
  await escrow.connect(employer).createJob(wage, workStart, workEnd, workCategoryCode, termsHash);
  return { jobId, wage, workStart, workEnd, workCategoryCode, termsHash };
}

/** Version of the latest hiring offer of `jobId` (the current offer while OFFERED). */
export async function offerNonce(escrow: Escrow, jobId: bigint) {
  return (await escrow.getJob(jobId)).offerNonce;
}

/** Creates a job and moves it to OFFERED for `worker` (offer nonce 1). */
export async function createOfferedJob(escrow: Escrow, employer: Signer, worker: Signer, opts: JobOptions = {}) {
  const job = await createJob(escrow, employer, opts);
  await escrow.connect(employer).hireWorker(job.jobId, worker.address);
  return { ...job, offerNonce: await offerNonce(escrow, job.jobId) };
}

/** Creates a job and moves it to HIRED with `worker`. */
export async function createHiredJob(escrow: Escrow, employer: Signer, worker: Signer, opts: JobOptions = {}) {
  const job = await createOfferedJob(escrow, employer, worker, opts);
  await escrow.connect(worker).acceptHire(job.jobId, job.offerNonce, job.termsHash);
  return job;
}

/** Creates a HIRED job, moves time to workStart and raises a dispute (DISPUTED). */
export async function createDisputedJob(escrow: Escrow, employer: Signer, worker: Signer, opts: JobOptions = {}) {
  const job = await createHiredJob(escrow, employer, worker, opts);
  await networkHelpers.time.increaseTo(job.workStart);
  await escrow.connect(employer).raiseDispute(job.jobId);
  return job;
}

/** Nonce of the latest settlement proposal (read-only call). */
export async function settlementNonce(escrow: Escrow, jobId: bigint): Promise<bigint> {
  return (await escrow.getJob(jobId)).settlementNonce;
}

/** Nonce of the latest cancellation request (read-only call, does not mine a block). */
export async function cancelNonce(escrow: Escrow, jobId: bigint): Promise<bigint> {
  return (await escrow.getJob(jobId)).cancelNonce;
}

/** Next transaction will be mined exactly at `timestamp`. */
export async function atTimestamp(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
}

/** Sum of wages of jobs whose funds are still held (FUNDED / OFFERED / HIRED / DISPUTED). */
export async function lockedSum(escrow: Escrow): Promise<bigint> {
  const next = await escrow.nextJobId();
  let sum = 0n;
  for (let id = 1n; id < next; id++) {
    const job = await escrow.getJob(id);
    if (UNSETTLED.has(job.status)) sum += job.wage;
  }
  return sum;
}
