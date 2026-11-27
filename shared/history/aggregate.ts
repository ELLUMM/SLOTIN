/**
 * Trade history and internal SlotIn career from JobEscrow events (DECISIONS.md §9-2, §9-3, §9-7; IMPLEMENTATION_PLAN B).
 * Pure functions over events read up to one fixed block; nothing is stored or cached (§9-8).
 *
 *   - jobFacts:       per job, the creation (immutable on-chain values), the hire, a dispute and the final event
 *   - workerCareer:   recognized SlotIn career of a worker — NORMAL / TIMEOUT / DISPUTE_PAID only, one per job id,
 *                     only jobs linked to a SlotIn posting whose terms pass the integrity check; the work category
 *                     and times come from the chain (JobCreated), never from the database. Jobs whose integrity
 *                     cannot be confirmed are listed apart and never counted. Hours are CONTRACTED hours
 *                     (workEnd - workStart, breaks included), not hours actually worked; the latest date and the
 *                     hours only count jobs whose workEnd has passed (chain time). Kept apart from the external
 *                     CareerSBT, which is never updated from it.
 *   - partyStats:     objective counts for both sides (§9-7); no fault, score or rating
 *   - offerRounds / cancellationRounds / settlementRounds: linked records of one job's timeline (§9-2)
 */
import { byChainOrder, type CompletionType, type EscrowEvent, sameAddress } from "./events.js";

export const RECOGNIZED_COMPLETIONS: readonly CompletionType[] = ["NORMAL", "TIMEOUT", "DISPUTE_PAID"];
export const DEFAULT_RECENT_LIMIT = 10;

export interface JobFacts {
  jobId: string;
  created: EscrowEvent | null;
  hired: EscrowEvent | null;
  dispute: EscrowEvent | null;
  finalized: EscrowEvent | null;
}

/** Facts per job id (the first JobCreated / WorkerHired / DisputeRaised / JobFinalized of each job). */
export function jobFacts(events: readonly EscrowEvent[]): Map<string, JobFacts> {
  const map = new Map<string, JobFacts>();
  for (const e of [...events].sort(byChainOrder)) {
    let f = map.get(e.jobId);
    if (f === undefined) map.set(e.jobId, (f = { jobId: e.jobId, created: null, hired: null, dispute: null, finalized: null }));
    if (e.name === "JobCreated") f.created ??= e;
    else if (e.name === "WorkerHired") f.hired ??= e;
    else if (e.name === "DisputeRaised") f.dispute ??= e;
    else if (e.name === "JobFinalized") f.finalized ??= e;
  }
  return map;
}

/** Integrity of the SlotIn posting behind a job (DB terms vs. the chain); ok = both hash and values match. */
export interface PostingCheck {
  postingId: number;
  title: string;
  workplaceName: string;
  ok: boolean;
  problems: string[];
}

export interface CareerJob {
  jobId: string;
  postingId: number;
  title: string;
  workplaceName: string;
  employer: string;
  workCategoryCode: number;
  wage: string;
  workStart: string;
  workEnd: string;
  completionType: CompletionType;
  finalizedBlock: number;
  finalizedTx: string;
  /** workEnd has passed (chain time): counted in the latest date and the contracted hours */
  workEnded: boolean;
}

export interface CategoryCareer {
  workCategoryCode: number;
  count: number;
  /** latest workEnd among this category's recognized jobs whose workEnd has passed (Unix s) */
  latestWorkEnd: string | null;
  contractedSeconds: string;
}

export interface WorkerCareer {
  recognizedTotal: number;
  byCategory: CategoryCareer[];
  /** contracted hours (workEnd - workStart, breaks included) of recognized jobs whose workEnd has passed */
  contractedSeconds: string;
  latestWorkEnd: string | null;
  distinctEmployers: number;
  /** recognized but workEnd not passed yet (paid early through a dispute settlement) */
  awaitingWorkEnd: number;
  recent: CareerJob[];
  /** paid jobs whose terms could not be verified: never counted */
  unverified: { jobId: string; completionType: string; postingId: number | null; problems: string[] }[];
}

/**
 * The worker's recognized SlotIn career. `postings` maps job id -> the posting check (absent = not a SlotIn job,
 * ignored). `now` = the fixed block's time.
 */
export function workerCareer(worker: string, facts: Iterable<JobFacts>, postings: ReadonlyMap<string, PostingCheck>, now: bigint, recentLimit = DEFAULT_RECENT_LIMIT): WorkerCareer {
  const jobs: CareerJob[] = [];
  const unverified: WorkerCareer["unverified"] = [];
  for (const f of facts) {
    if (f.hired === null || !sameAddress(f.hired.args.worker, worker)) continue;
    const ct = f.finalized?.args.completionType as CompletionType | undefined;
    if (ct === undefined || !RECOGNIZED_COMPLETIONS.includes(ct)) continue;
    const posting = postings.get(f.jobId);
    if (posting === undefined) continue; // not a SlotIn job (§9-3)
    const problems = [...posting.problems];
    if (f.created === null) problems.push("JobCreated");
    else if (f.hired.args.termsHash !== f.created.args.termsHash) problems.push("hiredTermsHash");
    if (!posting.ok || problems.length > 0) {
      unverified.push({ jobId: f.jobId, completionType: ct, postingId: posting.postingId, problems: [...new Set(problems)] });
      continue;
    }
    const c = f.created!.args;
    jobs.push({
      jobId: f.jobId,
      postingId: posting.postingId,
      title: posting.title,
      workplaceName: posting.workplaceName,
      employer: c.employer!,
      workCategoryCode: Number(c.workCategoryCode),
      wage: c.wage!,
      workStart: c.workStart!,
      workEnd: c.workEnd!,
      completionType: ct,
      finalizedBlock: f.finalized!.blockNumber,
      finalizedTx: f.finalized!.txHash,
      workEnded: BigInt(c.workEnd!) <= now,
    });
  }
  const categories = new Map<number, { count: number; latest: bigint | null; seconds: bigint }>();
  let seconds = 0n;
  let latest: bigint | null = null;
  for (const j of jobs) {
    const cat = categories.get(j.workCategoryCode) ?? { count: 0, latest: null, seconds: 0n };
    cat.count += 1;
    if (j.workEnded) {
      const end = BigInt(j.workEnd);
      const span = end - BigInt(j.workStart);
      cat.seconds += span;
      seconds += span;
      if (cat.latest === null || end > cat.latest) cat.latest = end;
      if (latest === null || end > latest) latest = end;
    }
    categories.set(j.workCategoryCode, cat);
  }
  const recent = [...jobs].sort((a, b) => Number(BigInt(b.workEnd) - BigInt(a.workEnd)) || b.finalizedBlock - a.finalizedBlock).slice(0, recentLimit);
  return {
    recognizedTotal: jobs.length,
    byCategory: [...categories.entries()]
      .sort(([a], [b]) => a - b)
      .map(([code, c]) => ({ workCategoryCode: code, count: c.count, latestWorkEnd: c.latest?.toString() ?? null, contractedSeconds: c.seconds.toString() })),
    contractedSeconds: seconds.toString(),
    latestWorkEnd: latest?.toString() ?? null,
    distinctEmployers: new Set(jobs.map((j) => j.employer.toLowerCase())).size,
    awaitingWorkEnd: jobs.filter((j) => !j.workEnded).length,
    recent,
    unverified: unverified.sort((a, b) => Number(BigInt(b.jobId) - BigInt(a.jobId))),
  };
}

/** Objective trade counts (§9-7), the same for both sides. */
export interface PartyStats {
  /** hiring confirmed (WorkerHired) */
  hired: number;
  paidNormal: number;
  paidTimeout: number;
  /** disputes raised: overlaps the outcome counts, a separate statistic */
  disputeRaised: number;
  disputePaid: number;
  disputeRefunded: number;
  disputeOpen: number;
  cancelledMutual: number;
  /** HIRED now (no dispute, not finalized) */
  inProgress: number;
}

/** Employer-only counts outside confirmed trades (pre-hire). */
export interface EmployerExtra {
  created: number;
  cancelledBeforeHire: number;
  expired: number;
  recruiting: number;
}

/** Counts over jobs where `account` is the hired worker (side "worker") or the employer (side "employer"). */
export function partyStats(facts: Iterable<JobFacts>, side: "worker" | "employer", account: string): PartyStats {
  const s: PartyStats = { hired: 0, paidNormal: 0, paidTimeout: 0, disputeRaised: 0, disputePaid: 0, disputeRefunded: 0, disputeOpen: 0, cancelledMutual: 0, inProgress: 0 };
  for (const f of facts) {
    if (f.hired === null) continue;
    if (!sameAddress(side === "worker" ? f.hired.args.worker : f.hired.args.employer, account)) continue;
    s.hired += 1;
    if (f.dispute !== null) s.disputeRaised += 1;
    const ct = f.finalized?.args.completionType;
    if (ct === undefined) {
      if (f.dispute !== null) s.disputeOpen += 1;
      else s.inProgress += 1;
    } else if (ct === "NORMAL") s.paidNormal += 1;
    else if (ct === "TIMEOUT") s.paidTimeout += 1;
    else if (ct === "DISPUTE_PAID") s.disputePaid += 1;
    else if (ct === "DISPUTE_REFUNDED") s.disputeRefunded += 1;
    else if (ct === "CANCELLED_MUTUAL") s.cancelledMutual += 1;
  }
  return s;
}

export function employerExtra(facts: Iterable<JobFacts>, employer: string): EmployerExtra {
  const x: EmployerExtra = { created: 0, cancelledBeforeHire: 0, expired: 0, recruiting: 0 };
  for (const f of facts) {
    if (f.created === null || !sameAddress(f.created.args.employer, employer)) continue;
    x.created += 1;
    const ct = f.finalized?.args.completionType;
    if (ct === "CANCELLED_BY_EMPLOYER") x.cancelledBeforeHire += 1;
    else if (ct === "EXPIRED") x.expired += 1;
    else if (ct === undefined && f.hired === null) x.recruiting += 1;
  }
  return x;
}

// ------------------------------------------------------------------------------------- one job's timeline

export type EventRef = Pick<EscrowEvent, "name" | "blockNumber" | "logIndex" | "txHash" | "actor">;
const ref = (e: EscrowEvent): EventRef => ({ name: e.name, blockNumber: e.blockNumber, logIndex: e.logIndex, txHash: e.txHash, actor: e.actor });

export interface OfferRound {
  nonce: number;
  worker: string;
  offered: EventRef;
  outcome: "PENDING" | "WITHDRAWN" | "REJECTED" | "HIRED" | "CLOSED";
  closedBy: EventRef | null;
  /** WorkerHired only: the terms hash the worker accepted */
  termsHash: string | null;
}

/** "Offer n -> withdrawn / rejected / accepted", linked by the offer nonce (§9-2). */
export function offerRounds(events: readonly EscrowEvent[]): OfferRound[] {
  const sorted = [...events].sort(byChainOrder);
  const rounds: OfferRound[] = [];
  for (const e of sorted) {
    if (e.name === "WorkerOffered") rounds.push({ nonce: Number(e.args.nonce), worker: e.args.worker!, offered: ref(e), outcome: "PENDING", closedBy: null, termsHash: null });
    else if (e.name === "OfferWithdrawn" || e.name === "OfferRejected" || e.name === "WorkerHired") {
      const r = rounds.find((x) => x.nonce === Number(e.args.nonce) && x.outcome === "PENDING");
      if (r === undefined) continue;
      r.outcome = e.name === "OfferWithdrawn" ? "WITHDRAWN" : e.name === "OfferRejected" ? "REJECTED" : "HIRED";
      r.closedBy = ref(e);
      if (e.name === "WorkerHired") r.termsHash = e.args.termsHash!;
    }
  }
  // an offer left open when the job was finalized (cancelled / expired while OFFERED)
  const fin = sorted.find((e) => e.name === "JobFinalized");
  for (const r of rounds) if (r.outcome === "PENDING" && fin !== undefined) [r.outcome, r.closedBy] = ["CLOSED", ref(fin)];
  return rounds;
}

export interface CancellationRound {
  nonce: string;
  requester: string;
  requested: EventRef;
  /** AGREED = the job ended as CANCELLED_MUTUAL; UNANSWERED = void at work start or the job moved on */
  outcome: "PENDING" | "REJECTED" | "AGREED" | "UNANSWERED";
  closedBy: EventRef | null;
}

/** Mutual-cancellation requests and their answers. `pendingOpen` = the request may still be answered now. */
export function cancellationRounds(events: readonly EscrowEvent[], pendingOpen: boolean): CancellationRound[] {
  const sorted = [...events].sort(byChainOrder);
  const rounds: CancellationRound[] = [];
  for (const e of sorted) {
    if (e.name === "CancellationRequested") rounds.push({ nonce: e.args.nonce!, requester: e.args.requester!, requested: ref(e), outcome: "PENDING", closedBy: null });
    else if (e.name === "CancellationRejected") {
      const r = rounds.find((x) => x.nonce === e.args.nonce && x.outcome === "PENDING");
      if (r !== undefined) [r.outcome, r.closedBy] = ["REJECTED", ref(e)];
    } else if (e.name === "JobFinalized" && e.args.completionType === "CANCELLED_MUTUAL") {
      const r = [...rounds].reverse().find((x) => x.outcome === "PENDING");
      if (r !== undefined) [r.outcome, r.closedBy] = ["AGREED", ref(e)];
    }
  }
  const last = rounds.at(-1);
  for (const r of rounds) if (r.outcome === "PENDING" && !(pendingOpen && r === last)) r.outcome = "UNANSWERED";
  return rounds;
}

export interface SettlementRound {
  nonce: string;
  proposer: string;
  outcome: string;
  proposed: EventRef;
  result: "PENDING" | "REJECTED" | "WITHDRAWN" | "AGREED";
  /** REJECTED: the rejecter; AGREED: JobFinalized (its actor agreed) */
  closedBy: EventRef | null;
}

/**
 * Settlement proposals (§9-2): the agreed one is the last proposal before JobFinalized (the contract enforces
 * the nonce and outcome); its agreeing party is JobFinalized.actor.
 */
export function settlementRounds(events: readonly EscrowEvent[]): SettlementRound[] {
  const sorted = [...events].sort(byChainOrder);
  const rounds: SettlementRound[] = [];
  for (const e of sorted) {
    if (e.name === "SettlementProposed") rounds.push({ nonce: e.args.nonce!, proposer: e.args.proposer!, outcome: e.args.outcome!, proposed: ref(e), result: "PENDING", closedBy: null });
    else if (e.name === "SettlementRejected" || e.name === "SettlementWithdrawn") {
      const r = rounds.find((x) => x.nonce === e.args.nonce && x.result === "PENDING");
      if (r !== undefined) [r.result, r.closedBy] = [e.name === "SettlementRejected" ? "REJECTED" : "WITHDRAWN", ref(e)];
    } else if (e.name === "JobFinalized" && (e.args.completionType === "DISPUTE_PAID" || e.args.completionType === "DISPUTE_REFUNDED")) {
      const r = [...rounds].reverse().find((x) => x.result === "PENDING");
      const expected = e.args.completionType === "DISPUTE_PAID" ? "PAY_WORKER" : "REFUND_EMPLOYER";
      if (r !== undefined && r.outcome === expected) [r.result, r.closedBy] = ["AGREED", ref(e)];
    }
  }
  return rounds;
}

/** Contiguous [from, to] block ranges of at most `size` blocks (size 0 = one range: no limit). */
export function blockRanges(from: number, to: number, size: number): [number, number][] {
  if (to < from) return [];
  if (size <= 0) return [[from, to]];
  const out: [number, number][] = [];
  for (let a = from; a <= to; a += size) out.push([a, Math.min(to, a + size - 1)]);
  return out;
}
