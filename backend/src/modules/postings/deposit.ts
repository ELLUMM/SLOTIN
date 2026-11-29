/**
 * Deposit idempotency and recovery of posting drafts (DECISIONS.md §15.19).
 *
 * A draft's terms carry a random 32-byte salt, so its termsHash identifies the draft: no other posting can have
 * the same hash. Everything here is derived from the chain and the existing relay rows (no extra state):
 *
 *   attempts  the draft's createJob relay requests (RelayRequest rows of the employer's wallet whose createJob
 *             termsHash is the draft's). Each is judged by what is known for sure:
 *               NOT_EXECUTED  refused before sending, never executed before its signed deadline, or a receipt
 *                             with enough confirmations that does not contain the draft's JobCreated
 *               CREATED       a receipt that contains the draft's JobCreated
 *               PENDING       queued, sent without a receipt yet, receipt not confirmed / not visible
 *               UNCERTAIN     the outcome was never attributed (a send error after which the forwarder nonce was
 *                             used: UNKNOWN with OUTCOME_UNATTRIBUTED; a process stop in the send window of an
 *                             earlier version: REJECTED "server stopped before sending"): never cleared
 *                             automatically — an empty log scan alone is not proof (a lagging log node returns
 *                             nothing). The draft is not deposited again; a job that appears is still linked.
 *   jobs      the draft's JobCreated events: the employer's log scan (every range must succeed) plus the
 *             receipts of the attempts (a sponsored deposit is found even before the log node indexed it)
 *
 * A new createJob is allowed only when no job exists and every attempt is NOT_EXECUTED.
 * A node error is never read as "nothing found": it fails the request (503) and nothing is sent.
 *
 * Linking (activation / recovery): among the draft's confirmed jobs with intact terms (hash and values, the
 * employer's wallet, DB condition copies) not linked to another posting, the earliest FUNDED one is linked while
 * the chain time is before workStart. A linked posting keeps its link; the other jobs are reported as
 * unlinked and can be refunded (cancelJob before workStart, expireJob after it).
 */
import { getAddress, Interface, keccak256 } from "ethers";
import { parseCanonicalTerms } from "../../../../shared/terms/terms.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { ChainHead, CreatedJobLog, JobChain, JobCreatedEvent, OnchainJob } from "../../chain/jobs.js";
import type { Db } from "../../db/client.js";
import type { JobPosting, RelayRequest } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { isUnattributed } from "../relay/policy.js";
import { conditionCopyProblems, integrityProblems } from "./routes.js";

export const CREATE_JOB_FN = "JobEscrow.createJob";
const CREATE_JOB = new Interface(["function createJob(uint256 wage, uint64 workStart, uint64 workEnd, uint16 workCategoryCode, bytes32 termsHash)"]);
/** reason written by the startup recovery of earlier versions: the request may have been sent before the stop */
const LEGACY_STOPPED = "server stopped before sending";

export interface DepositDeps {
  db: Db;
  jobs: JobChain;
  /** confirmations required before a job is linked or a receipt is trusted (CHAIN_CONFIRMATIONS) */
  confirmations: number;
  /** re-checks an unclear relay outcome from the chain; never sends (relay service) */
  refreshRelay?: (r: RelayRequest) => Promise<RelayRequest>;
}

export const draftTermsHash = (p: Pick<JobPosting, "termsJson">) => keccak256(new TextEncoder().encode(p.termsJson)).toLowerCase();

/** termsHash of a stored createJob relay request; null when its data is not a createJob call */
export function relayTermsHash(r: Pick<RelayRequest, "requestJson">): string | null {
  try {
    const data = (JSON.parse(r.requestJson) as { data?: string }).data;
    const tx = data === undefined ? null : CREATE_JOB.parseTransaction({ data });
    return tx === null ? null : (tx.args[4] as string).toLowerCase();
  } catch {
    return null;
  }
}

/** The draft's createJob relay requests from this wallet, oldest first. */
export async function draftAttempts(db: Db, wallet: string, termsHash: string): Promise<RelayRequest[]> {
  const rows = await db.relayRequest.findMany({ where: { functionName: CREATE_JOB_FN, signer: getAddress(wallet) }, orderBy: { id: "asc" } });
  return rows.filter((r) => relayTermsHash(r) === termsHash.toLowerCase());
}

export type AttemptKind = "NOT_EXECUTED" | "CREATED" | "PENDING" | "UNCERTAIN";
export interface Attempt {
  relayId: number;
  status: string;
  txHash: string | null;
  kind: AttemptKind;
  reason: string;
}

export interface DraftJob {
  jobId: bigint;
  txHash: string;
  blockNumber: number;
  confirmations: number;
  event: JobCreatedEvent;
}

/** The chain as one evaluation sees it: one latest block and the employer's complete JobCreated scan up to it. */
export interface ChainView {
  head: ChainHead;
  created: CreatedJobLog[];
}

/**
 * `fresh`: read the whole log history again (no remembered ranges). Required whenever the result may allow a new
 * deposit (relay checks); recovery and lists may use the remembered ranges (they never allow a deposit).
 */
export async function chainView(jobs: JobChain, wallet: string, opts: { fresh?: boolean } = {}): Promise<ChainView> {
  const head = await chainRead(() => jobs.head());
  const created = await chainRead(() => jobs.jobsCreatedBy(wallet, head.number, opts));
  return { head, created };
}

export interface DraftDeposit {
  termsHash: string;
  head: ChainHead;
  /** chain time >= workStart: the draft can no longer be deposited or activated */
  expired: boolean;
  attempts: Attempt[];
  /** the draft's jobs on chain (scan + receipts), by job id */
  jobs: DraftJob[];
  /** relay rows cleared as NOT_EXECUTED (checked again in the send queue) */
  clearedIds: number[];
  /** an attempt still in flight or unconfirmed (kind PENDING) */
  pending: Attempt | null;
  /** an attempt whose outcome cannot be attributed (kind UNCERTAIN): blocks a new deposit for good */
  uncertain: Attempt | null;
}

async function judgeAttempt(deps: DepositDeps, r0: RelayRequest, termsHash: string, view: ChainView, jobsOut: Map<string, DraftJob>): Promise<Attempt> {
  let r = r0;
  if ((r.status === "SUBMITTED" || r.status === "UNKNOWN") && deps.refreshRelay !== undefined) r = await deps.refreshRelay(r);
  const at = (kind: AttemptKind, reason: string): Attempt => ({ relayId: r.id, status: r.status, txHash: r.txHash, kind, reason });
  if (r.status === "RECEIVED") return at("PENDING", "received, not sent yet");
  if (r.status === "REJECTED") return r.failureReason?.startsWith(LEGACY_STOPPED) ? at("UNCERTAIN", "stopped while processing") : at("NOT_EXECUTED", "refused or expired before execution");
  if (isUnattributed(r)) return at("UNCERTAIN", "the forwarder nonce was used but no transaction is known");
  // UNKNOWN without a hash: a send error or a stop, decided by the forwarder nonce / deadline (refreshRelay)
  if (r.txHash === null) return at("PENDING", "send outcome not known yet");
  const rc = await chainRead(() => deps.jobs.receipt(r.txHash!));
  if (rc === null) return at("PENDING", "transaction not mined (or not visible) yet");
  const ev = rc.status === 1 ? rc.jobsCreated.find((e) => e.termsHash === termsHash) : undefined;
  if (ev !== undefined) {
    const key = ev.jobId.toString();
    if (!jobsOut.has(key)) jobsOut.set(key, { jobId: ev.jobId, txHash: r.txHash, blockNumber: rc.blockNumber, confirmations: Math.min(rc.confirmations, view.head.number - rc.blockNumber + 1), event: ev });
    return at("CREATED", `job #${key}`);
  }
  if (rc.confirmations >= deps.confirmations) return at("NOT_EXECUTED", rc.status === 1 ? "confirmed transaction without this draft's job" : "transaction reverted (confirmed)");
  return at("PENDING", `waiting for confirmations (${rc.confirmations}/${deps.confirmations})`);
}

/**
 * Everything known about one draft's deposit. Node errors throw 503 (CHAIN_UNAVAILABLE): the caller never
 * treats a failed read as "no deposit".
 */
export async function draftDeposit(deps: DepositDeps, p: JobPosting, wallet: string, view?: ChainView, known: DraftJob[] = []): Promise<DraftDeposit> {
  const termsHash = draftTermsHash(p);
  const v = view ?? (await chainView(deps.jobs, wallet));
  // jobs already found in a receipt by the caller (activation with a transaction hash)
  const jobs = new Map<string, DraftJob>(known.filter((j) => j.event.termsHash === termsHash).map((j) => [j.jobId.toString(), j]));
  for (const e of v.created) {
    if (e.termsHash !== termsHash) continue;
    jobs.set(e.jobId.toString(), { jobId: e.jobId, txHash: e.txHash, blockNumber: e.blockNumber, confirmations: v.head.number - e.blockNumber + 1, event: e });
  }
  const attempts: Attempt[] = [];
  for (const r of await draftAttempts(deps.db, wallet, termsHash)) attempts.push(await judgeAttempt(deps, r, termsHash, v, jobs));
  return {
    termsHash,
    head: v.head,
    expired: v.head.timestamp >= p.workStart,
    attempts,
    jobs: [...jobs.values()].sort((a, b) => (a.jobId < b.jobId ? -1 : 1)),
    clearedIds: attempts.filter((a) => a.kind === "NOT_EXECUTED").map((a) => a.relayId),
    pending: attempts.find((a) => a.kind === "PENDING") ?? null,
    uncertain: attempts.find((a) => a.kind === "UNCERTAIN") ?? null,
  };
}

/** Throws unless a new createJob of this draft is safe: no job of it on chain and no attempt that may still execute. */
export function requireNoDeposit(d: DraftDeposit): void {
  if (d.jobs.length > 0) throw new AppError(409, "DRAFT_ALREADY_DEPOSITED", `This draft already has an on-chain job (#${d.jobs.map((j) => j.jobId).join(", #")}); recover it instead of depositing again`);
  if (d.pending !== null) throw new AppError(409, "DEPOSIT_PENDING", `A deposit of this draft (relay request #${d.pending.relayId}) is not finished or not confirmed yet: ${d.pending.reason}`);
  if (d.uncertain !== null) throw new AppError(409, "DEPOSIT_UNRESOLVED", `The outcome of deposit request #${d.uncertain.relayId} of this draft cannot be determined (${d.uncertain.reason}); it may already have been executed. This draft is not deposited again; a job of it that appears is still linked or listed for refund`);
  if (d.expired) throw new AppError(409, "DRAFT_EXPIRED", "The work start time has passed (chain time); this draft can no longer be deposited");
}

/** Gate re-checked inside the relayer's send queue (serialised): no other attempt of the draft appeared or restarted. */
export interface CreateJobGate {
  termsHash: string;
  clearedIds: number[];
}

export async function queueGateProblem(db: Db, row: Pick<RelayRequest, "id" | "signer">, gate: CreateJobGate): Promise<string | null> {
  for (const r of await draftAttempts(db, row.signer, gate.termsHash)) {
    if (r.id === row.id) continue;
    // refused before sending (also by this gate) = never executed, whenever it appeared
    if (r.status === "REJECTED" && !r.failureReason?.startsWith(LEGACY_STOPPED)) continue;
    // a failed attempt already judged NOT_EXECUTED when this request was checked
    if (r.status === "FAILED" && gate.clearedIds.includes(r.id)) continue;
    return `another deposit request of this draft (#${r.id}) is ${r.status}`;
  }
  return null;
}

// --------------------------------------------------------------------------------------------- linking

export interface JudgedJob extends DraftJob {
  job: OnchainJob;
  problems: string[];
  linkedTo: number | null;
}

/** Current state, integrity and link of each confirmed job of the draft. */
export async function judgeJobs(deps: DepositDeps, p: JobPosting, wallet: string, d: DraftDeposit): Promise<{ confirmed: JudgedJob[]; unconfirmed: DraftJob[] }> {
  const doc = parseCanonicalTerms(p.termsJson);
  const confirmed: JudgedJob[] = [];
  const unconfirmed: DraftJob[] = [];
  for (const j of d.jobs) {
    if (j.confirmations < deps.confirmations) {
      unconfirmed.push(j);
      continue;
    }
    const job = await chainRead(() => deps.jobs.getJob(j.jobId));
    const problems = integrityProblems(doc, p.termsJson, { ...j.event }, deps.jobs);
    if (j.event.employer.toLowerCase() !== wallet.toLowerCase()) problems.push("employer (not your wallet)");
    problems.push(...integrityProblems(doc, p.termsJson, job, deps.jobs).map((x) => `${x} (current)`));
    problems.push(...conditionCopyProblems(p, doc));
    const linked = await deps.db.jobPosting.findUnique({ where: { chainJobId: j.jobId.toString() }, select: { id: true } });
    confirmed.push({ ...j, job, problems: [...new Set(problems)], linkedTo: linked === null ? null : linked.id });
  }
  return { confirmed, unconfirmed };
}

export type RecoverState = "ACTIVE" | "PENDING" | "NOT_DEPOSITED" | "EXPIRED" | "BLOCKED" | "UNRESOLVED";

export interface RecoverResult {
  state: RecoverState;
  /** the linked job (ACTIVE) */
  jobId: string | null;
  /** the draft's other jobs (not linked to it) */
  others: { jobId: string; status: string; txHash: string }[];
  pending: { relayId: number; txHash: string | null; reason: string } | null;
  confirmations: { have: number; need: number } | null;
  reason: string;
}

/**
 * Links the draft to its earliest valid FUNDED job when it can, or says why not. Idempotent: an active posting
 * keeps its link (repeated calls return ACTIVE), the link is a conditional update (chainJobId null -> id) and a
 * job linked to another posting is never linked again.
 */
export async function recoverDraft(deps: DepositDeps & { now: () => number }, p: JobPosting, wallet: string, known: DraftJob[] = []): Promise<RecoverResult> {
  const base = { jobId: null, others: [], pending: null, confirmations: null };
  if (p.chainJobId !== null) return { ...base, state: "ACTIVE", jobId: p.chainJobId, reason: "already active" };
  const d = await draftDeposit(deps, p, wallet, undefined, known);
  const { confirmed, unconfirmed } = await judgeJobs(deps, p, wallet, d);
  const pending = d.pending === null ? null : { relayId: d.pending.relayId, txHash: d.pending.txHash, reason: d.pending.reason };
  const linkable = confirmed.filter((j) => j.problems.length === 0 && j.linkedTo === null && j.job.status === "FUNDED");
  const others = (except: string | null) => [...confirmed.map((j) => ({ jobId: j.jobId.toString(), status: j.job.status, txHash: j.txHash })), ...unconfirmed.map((j) => ({ jobId: j.jobId.toString(), status: "UNCONFIRMED", txHash: j.txHash }))].filter((j) => j.jobId !== except);
  const firstUnconfirmed = unconfirmed[0];
  const conf = firstUnconfirmed === undefined ? null : { have: firstUnconfirmed.confirmations, need: deps.confirmations };

  if (d.jobs.length === 0) {
    if (pending !== null) return { ...base, state: "PENDING", pending, reason: pending.reason };
    if (d.uncertain !== null) return { ...base, state: "UNRESOLVED", pending: { relayId: d.uncertain.relayId, txHash: d.uncertain.txHash, reason: d.uncertain.reason }, reason: "the outcome of an earlier deposit request cannot be determined and it may already have been executed: this draft is not deposited again; a job of it that appears on chain is still linked (before workStart) or listed for refund" };
    if (d.expired) return { ...base, state: "EXPIRED", reason: "the work start time has passed (chain time) without a deposit" };
    return { ...base, state: "NOT_DEPOSITED", reason: "no job of this draft on chain and no deposit in progress" };
  }
  if (d.expired) return { ...base, state: "EXPIRED", others: others(null), pending, reason: "the work start time has passed (chain time): the draft's jobs are not activated; refund them with expireJob" };
  const pick = linkable[0];
  if (pick !== undefined) {
    const done = await deps.db.jobPosting.updateMany({ where: { id: p.id, chainJobId: null }, data: { chainJobId: pick.jobId.toString(), createTxHash: pick.txHash.toLowerCase(), activatedAt: new Date(deps.now()) } }).catch((e: unknown) => {
      if ((e as { code?: string })?.code === "P2002") throw new AppError(409, "JOB_ALREADY_LINKED", "This job is linked to another posting");
      throw e;
    });
    const now = await deps.db.jobPosting.findUniqueOrThrow({ where: { id: p.id } });
    if (done.count !== 1 && now.chainJobId === null) throw new AppError(409, "INVALID_STATE", "The posting changed meanwhile; try again");
    return { ...base, state: "ACTIVE", jobId: now.chainJobId, others: others(now.chainJobId), pending, reason: done.count === 1 ? "linked" : "already active" };
  }
  // nothing linkable yet: a job still short of confirmations, or an attempt in flight, may become the link
  if (unconfirmed.length > 0) return { ...base, state: "PENDING", others: others(null), pending, confirmations: conf, reason: `waiting for confirmations (${conf!.have}/${conf!.need})` };
  if (pending !== null) return { ...base, state: "PENDING", others: others(null), pending, reason: pending.reason };
  return { ...base, state: "BLOCKED", others: others(null), pending, reason: "the draft's jobs cannot be activated (not FUNDED, terms mismatch or linked elsewhere); refund them from the unlinked jobs list" };
}
