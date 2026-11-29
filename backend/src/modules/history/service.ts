/**
 * Trade history, internal SlotIn career and bidirectional statistics (DECISIONS.md §9-2, §9-3, §9-7, §9-9;
 * IMPLEMENTATION_PLAN B1–B5). Read from the chain on request at ONE fixed block (events, getJob, block times,
 * the forwarder domain); nothing is stored or cached between requests (§9-8). Only jobs linked to a SlotIn
 * posting (JobPosting.chainJobId) count.
 *
 * Actors are the accounts the contract recorded in its events (_msgSender()), never tx.from. For each event the
 * requester (signer) and the submitter (transaction sender, the relayer when relayed) are shown apart; the
 * requester is named only when the correspondence is confirmed from public data (shared/history/forwarder.ts).
 * Integrity: the database's terms (category, times, wage, …) are trusted only when they hash to the on-chain
 * termsHash and match the on-chain values; career counts use the on-chain values and skip unverified jobs.
 */
import { formatUnits, getAddress, Interface, keccak256, ZeroAddress } from "ethers";
import { cancellationRounds, employerExtra, jobFacts, type JobFacts, offerRounds, partyStats, type PostingCheck, settlementRounds, workerCareer } from "../../../../shared/history/aggregate.js";
import { byChainOrder, type EscrowEvent, JOB_EVENT_NAMES, sameAddress } from "../../../../shared/history/events.js";
import { type ActionEvidence, directEvidence, type ExecutedEvent, type ForwarderCall, forwardedEvidence, type MatchResult, matchForwardedRequests, otherEvidence, type SignedForwardRequest } from "../../../../shared/history/forwarder.js";
import { parseCanonicalTerms } from "../../../../shared/terms/terms.js";
import { termsIntegrityProblems } from "../../../../shared/terms/integrity.js";
import { type ChainSnapshot, type HistoryChain, isHistoricalStateUnavailable, type JobAt, type RawLog } from "../../chain/history.js";
import { recoverSigner } from "../../chain/relay.js";
import type { ChainNetwork } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { JobPosting } from "../../generated/prisma/client.ts";

export interface HistoryDeps {
  db: Db;
  history: HistoryChain;
  network: ChainNetwork;
  recentLimit: number;
}

const FORWARDER_IFACE = new Interface([
  "function execute((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) payable",
  "function executeBatch((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature)[] requests, address refundReceiver) payable",
  "event ExecutedForwardRequest(address indexed signer, uint256 nonce, bool success)",
]);
const TRANSFER_IFACE = new Interface(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
export const EXPLORER_TX: Record<ChainNetwork, string | null> = { localhost: null, sepolia: "https://sepolia.etherscan.io/tx/" };

/** Per-request memo of chain reads (dropped with the request). */
class Reader {
  private readonly memo = new Map<string, Promise<unknown>>();
  constructor(readonly chain: HistoryChain) {}
  private once<T>(key: string, f: () => Promise<T>): Promise<T> {
    let p = this.memo.get(key) as Promise<T> | undefined;
    if (p === undefined) this.memo.set(key, (p = f()));
    return p;
  }
  blockTime = (n: number) => this.once(`b${n}`, () => this.chain.blockTime(n));
  tx = (h: string) => this.once(`t${h}`, () => this.chain.transaction(h));
  receipt = (h: string) => this.once(`r${h}`, () => this.chain.receipt(h));
  domain = (n: number) => this.once(`d${n}`, () => this.chain.forwarderDomain(n));
  trusted = (to: string, n: number) => this.once(`f${to.toLowerCase()}${n}`, () => this.chain.isTrustedForwarder(to, n));
}

// ------------------------------------------------------------------------------------- B5 evidence

function decodeForwarderCall(data: string): ForwarderCall | null {
  let tx;
  try {
    tx = FORWARDER_IFACE.parseTransaction({ data });
  } catch {
    return null;
  }
  if (tx === null) return null;
  const req = (r: { from: string; to: string; value: bigint; gas: bigint; deadline: bigint; data: string; signature: string }): SignedForwardRequest => ({
    from: getAddress(r.from),
    to: getAddress(r.to),
    value: r.value,
    gas: r.gas,
    deadline: r.deadline,
    data: r.data,
    signature: r.signature,
  });
  if (tx.name === "execute") return { kind: "execute", requests: [req(tx.args[0])], atomic: true };
  if (tx.name === "executeBatch") return { kind: "executeBatch", requests: (tx.args[0] as unknown[]).map((r) => req(r as never)), atomic: tx.args[1] === ZeroAddress };
  return null;
}

function executedEvents(logs: readonly RawLog[], forwarder: string): ExecutedEvent[] {
  const out: ExecutedEvent[] = [];
  for (const l of logs) {
    if (!sameAddress(l.address, forwarder)) continue;
    const p = FORWARDER_IFACE.parseLog({ topics: [...l.topics], data: l.data });
    if (p?.name === "ExecutedForwardRequest") out.push({ logIndex: l.index, signer: getAddress(p.args.signer as string), nonce: p.args.nonce as bigint, success: p.args.success as boolean });
  }
  return out;
}

/**
 * Whether `target` trusted SlotIn's forwarder when the transaction executed.
 * - JobEscrow and MockToken: the trusted forwarder is an immutable constructor value (OpenZeppelin 5.6
 *   ERC2771Context `_trustedForwarder`; neither contract overrides isTrustedForwarder) in code without
 *   selfdestruct or upgrade, whose runtime code hash is checked against the deployment record at every start.
 *   The answer at the request's fixed block is therefore the answer at execution, and it is still read from the
 *   chain (not assumed). Reading at the fixed block works on nodes that keep only recent state (public RPCs).
 * - Any other target (e.g. in someone else's executeBatch) could change: read at the execution block; null when
 *   the node no longer serves that block's state, and the requester is then not confirmed (never assumed).
 */
async function trustAtExecution(r: Reader, target: string, executedAt: number, fixedBlock: number): Promise<boolean | null> {
  if (sameAddress(target, r.chain.escrow) || sameAddress(target, r.chain.token)) return r.trusted(target, fixedBlock);
  try {
    return await r.trusted(target, executedAt);
  } catch (e) {
    if (isHistoricalStateUnavailable(e)) return null;
    throw e;
  }
}

/** Evidence (route, requester vs. submitter) of every escrow event, keyed by `${txHash}:${logIndex}`; `fixedBlock` = the request's snapshot. */
async function evidenceOf(r: Reader, events: readonly EscrowEvent[], fixedBlock: number): Promise<Map<string, ActionEvidence>> {
  const { chain } = r;
  const out = new Map<string, ActionEvidence>();
  const byTx = new Map<string, EscrowEvent[]>();
  for (const e of events) byTx.set(e.txHash, [...(byTx.get(e.txHash) ?? []), e]);
  for (const [hash, evs] of byTx) {
    const tx = await r.tx(hash);
    if (sameAddress(tx.to, chain.escrow)) {
      for (const e of evs) out.set(`${hash}:${e.logIndex}`, directEvidence(e.actor, tx.from));
      continue;
    }
    const call = sameAddress(tx.to, chain.forwarder) ? decodeForwarderCall(tx.data) : null;
    if (call === null) {
      for (const e of evs) out.set(`${hash}:${e.logIndex}`, otherEvidence(tx.from));
      continue;
    }
    const receipt = await r.receipt(hash);
    // SlotIn's forwarder domain is fixed at construction (OpenZeppelin EIP712: immutable name / version, the
    // chain id and the forwarder's own address; no setter, no upgrade) and its code hash is checked at every
    // start, so the domain at the request's fixed block is the domain at execution. It must name this chain and
    // this forwarder. Nonces are not read from state: they come from the transaction's ExecutedForwardRequest events.
    const domain = await r.domain(fixedBlock);
    if (domain.chainId === undefined || domain.chainId === null || BigInt(domain.chainId) !== BigInt(chain.chainId) || !sameAddress(String(domain.verifyingContract), chain.forwarder)) {
      throw new Error("the forwarder's EIP-712 domain does not match this deployment");
    }
    const trusted = new Map<string, boolean | null>();
    for (const q of call.requests) trusted.set(q.to.toLowerCase(), await trustAtExecution(r, q.to, tx.blockNumber, fixedBlock));
    const unknown = [...trusted].filter(([, v]) => v === null).map(([to]) => to);
    const ctx = {
      blockTimestamp: await r.blockTime(tx.blockNumber),
      isTrusted: (to: string) => trusted.get(to.toLowerCase()) === true,
      recover: (q: SignedForwardRequest, nonce: bigint) => recoverSigner(domain, q, nonce),
    };
    const result: MatchResult =
      unknown.length > 0
        ? { ok: false, reason: `실행 당시 대상 컨트랙트(${unknown.join(", ")})의 Forwarder 신뢰 여부를 노드에서 확인할 수 없음` }
        : matchForwardedRequests(call, executedEvents(receipt.logs, chain.forwarder), ctx);
    const describe = (q: SignedForwardRequest) => describeCall(chain, q);
    for (const e of evs) out.set(`${hash}:${e.logIndex}`, forwardedEvidence(e.logIndex, e.actor, chain.escrow, tx.from, call, result, ctx, describe));
  }
  return out;
}

function describeCall(chain: HistoryChain, q: SignedForwardRequest): string | null {
  const iface = sameAddress(q.to, chain.escrow) ? chain.escrowIface : sameAddress(q.to, chain.token) ? chain.tokenIface : null;
  if (iface === null) return `${q.to} ${q.data.slice(0, 10)}`;
  try {
    const d = iface.parseTransaction({ data: q.data });
    return d === null ? q.data.slice(0, 10) : `${d.name}(${d.args.map(String).join(", ")})`;
  } catch {
    return q.data.slice(0, 10);
  }
}

// ------------------------------------------------------------------------------------- B1 timeline

/** The fixed block, events and job state of one SlotIn job (enough for the access check). */
export interface JobBase {
  snapshot: ChainSnapshot;
  posting: JobPosting;
  events: EscrowEvent[];
  job: JobAt;
  /** the hired worker (WorkerHired), null before hiring */
  hiredWorker: string | null;
}

/** null when the job id is not linked to a SlotIn posting. */
export async function loadJob(deps: HistoryDeps, jobId: string): Promise<JobBase | null> {
  const posting = await deps.db.jobPosting.findUnique({ where: { chainJobId: jobId } });
  if (posting === null) return null;
  const snapshot = await deps.history.snapshot();
  const events = (await deps.history.escrowEvents({ names: JOB_EVENT_NAMES, jobIds: [jobId] }, snapshot.blockNumber)).sort(byChainOrder);
  const job = await deps.history.jobAt(jobId, snapshot.blockNumber);
  const hired = events.find((e) => e.name === "WorkerHired");
  return { snapshot, posting, events, job, hiredWorker: hired?.args.worker ?? null };
}

/** Parties of a job (§9-2, decision 2026-11-28): the employer and the hired worker. */
export function isParty(base: JobBase, wallet: string | null): boolean {
  return wallet !== null && (sameAddress(base.job.employer, wallet) || sameAddress(base.hiredWorker, wallet));
}

function onchainTerms(c: { employer?: string; wage?: string; workStart?: string; workEnd?: string; workCategoryCode?: string | number; termsHash?: string }) {
  return { employer: c.employer!, wage: BigInt(c.wage!), workStart: BigInt(c.workStart!), workEnd: BigInt(c.workEnd!), workCategoryCode: Number(c.workCategoryCode), termsHash: c.termsHash! };
}

/**
 * Transfer of `token` in `logs` from -> to of `amount`, the closest to the escrow log at `near` (the deposit is
 * pulled before JobCreated; the payout is sent after JobFinalized is emitted).
 */
function transferNear(logs: readonly RawLog[], token: string, from: string, to: string, near: number, amount?: string) {
  let found: { from: string; to: string; amount: string; logIndex: number } | null = null;
  for (const l of logs) {
    if (!sameAddress(l.address, token)) continue;
    const p = TRANSFER_IFACE.parseLog({ topics: [...l.topics], data: l.data });
    if (p === null || !sameAddress(p.args.from as string, from) || !sameAddress(p.args.to as string, to)) continue;
    if (amount !== undefined && (p.args.value as bigint).toString() !== amount) continue;
    if (found !== null && Math.abs(found.logIndex - near) <= Math.abs(l.index - near)) continue;
    found = { from: getAddress(p.args.from as string), to: getAddress(p.args.to as string), amount: (p.args.value as bigint).toString(), logIndex: l.index };
  }
  return found;
}

export async function buildTimeline(deps: HistoryDeps, base: JobBase) {
  const { history: chain } = deps;
  const r = new Reader(chain);
  const { snapshot, posting, events, job } = base;
  const evidence = await evidenceOf(r, events, snapshot.blockNumber);
  const timed: (EscrowEvent & { timestamp: string; evidence: ActionEvidence })[] = [];
  for (const e of events) {
    timed.push({ ...e, timestamp: (await r.blockTime(e.blockNumber)).toString(), evidence: evidence.get(`${e.txHash}:${e.logIndex}`)! });
  }
  const created = events.find((e) => e.name === "JobCreated") ?? null;
  const hired = events.find((e) => e.name === "WorkerHired") ?? null;
  const dispute = events.find((e) => e.name === "DisputeRaised") ?? null;
  const fin = events.find((e) => e.name === "JobFinalized") ?? null;
  const timeOf = (e: EscrowEvent | null) => (e === null ? null : timed.find((t) => t.txHash === e.txHash && t.logIndex === e.logIndex)!.timestamp);

  // terms: DB text vs. the chain (hash and values), and the hash the worker accepted
  let problems: string[];
  let doc: ReturnType<typeof parseCanonicalTerms> | null = null;
  try {
    doc = parseCanonicalTerms(posting.termsJson);
    problems = termsIntegrityProblems(posting.termsJson, onchainTerms(job), chain, keccak256, doc);
  } catch {
    problems = ["termsJson"]; // the stored text no longer parses
  }
  if (created === null) problems.push("JobCreated");
  let deposit = null;
  if (created !== null) {
    const rc = await r.receipt(created.txHash);
    const t = transferNear(rc.logs, chain.token, created.args.employer!, chain.escrow, created.logIndex, created.args.wage);
    deposit = { txHash: created.txHash, blockNumber: created.blockNumber, timestamp: timeOf(created), ...(t ?? { from: null, to: null, amount: null, logIndex: null }), matchesWage: t !== null };
  }
  let payout = null;
  if (fin !== null) {
    const rc = await r.receipt(fin.txHash);
    const t = transferNear(rc.logs, chain.token, chain.escrow, fin.args.recipient!, fin.logIndex, fin.args.amount);
    payout = { txHash: fin.txHash, ...(t ?? { from: null, to: null, amount: null, logIndex: null }), matchesAmount: t !== null };
  }
  const pendingCancellation = job.status === "HIRED" && snapshot.timestamp < BigInt(job.workStart) && job.cancelRequester !== ZeroAddress;
  return {
    snapshot: { blockNumber: snapshot.blockNumber, timestamp: snapshot.timestamp.toString() },
    network: deps.network,
    chainId: chain.chainId,
    explorerTx: EXPLORER_TX[deps.network],
    contracts: { JobEscrow: chain.escrow, MockToken: chain.token, Forwarder: chain.forwarder },
    job: { jobId: posting.chainJobId!, ...job },
    hiredWorker: base.hiredWorker,
    posting: { id: posting.id, title: posting.title, workplaceName: posting.workplaceName, workLocation: posting.workLocation, breakMinutes: posting.breakMinutes, duties: posting.duties },
    terms: {
      json: posting.termsJson,
      salt: posting.termsSalt,
      schemaVersion: posting.termsSchemaVersion,
      document: doc,
      recomputedHash: keccak256(new TextEncoder().encode(posting.termsJson)).toLowerCase(),
      onchainHash: job.termsHash,
      integrity: { ok: problems.length === 0, problems },
      accepted: hired === null ? null : { termsHash: hired.args.termsHash!, offerNonce: Number(hired.args.nonce), matchesOnchain: hired.args.termsHash === job.termsHash },
    },
    deposit,
    payout,
    events: timed,
    offers: offerRounds(events),
    cancellations: cancellationRounds(events, pendingCancellation),
    dispute: dispute === null ? null : { actor: dispute.actor, txHash: dispute.txHash, blockNumber: dispute.blockNumber, timestamp: timeOf(dispute) },
    settlements: settlementRounds(events),
    final:
      fin === null
        ? null
        : { status: fin.args.status!, completionType: fin.args.completionType!, recipient: fin.args.recipient!, amount: fin.args.amount!, actor: fin.actor, txHash: fin.txHash, blockNumber: fin.blockNumber, timestamp: timeOf(fin) },
  };
}
export type Timeline = Awaited<ReturnType<typeof buildTimeline>>;

// ------------------------------------------------------------------------------------- B2 / B3 aggregates

/** Posting checks (DB terms vs. the on-chain JobCreated values) of the SlotIn jobs among `facts`. */
async function postingChecks(deps: Pick<HistoryDeps, "db" | "history">, facts: ReadonlyMap<string, JobFacts>): Promise<Map<string, PostingCheck>> {
  const ids = [...facts.keys()];
  const rows = ids.length === 0 ? [] : await deps.db.jobPosting.findMany({ where: { chainJobId: { in: ids } } });
  const out = new Map<string, PostingCheck>();
  for (const p of rows) {
    const f = facts.get(p.chainJobId!)!;
    let problems: string[];
    try {
      problems = f.created === null ? ["JobCreated"] : termsIntegrityProblems(p.termsJson, onchainTerms(f.created.args), deps.history, keccak256);
    } catch {
      problems = ["termsJson"]; // the stored text no longer parses
    }
    out.set(p.chainJobId!, { postingId: p.id, title: p.title, workplaceName: p.workplaceName, ok: problems.length === 0, problems });
  }
  return out;
}

const slotinOnly = (facts: ReadonlyMap<string, JobFacts>, checks: ReadonlyMap<string, PostingCheck>) => [...facts.values()].filter((f) => checks.has(f.jobId));

/** A worker's internal SlotIn career and statistics read at `snapshot` (one block; reused within a request). */
export async function workerCareerAt(deps: Pick<HistoryDeps, "db" | "history" | "recentLimit">, wallet: string, snapshot: ChainSnapshot) {
  const chain = deps.history;
  const hired = await chain.escrowEvents({ names: ["WorkerHired"], worker: wallet }, snapshot.blockNumber);
  const ids = [...new Set(hired.map((e) => e.jobId))];
  const rest = ids.length === 0 ? [] : await chain.escrowEvents({ names: ["JobCreated", "DisputeRaised", "JobFinalized"], jobIds: ids }, snapshot.blockNumber);
  const facts = jobFacts([...hired, ...rest]);
  const checks = await postingChecks(deps, facts);
  return {
    career: workerCareer(wallet, slotinOnly(facts, checks), checks, snapshot.timestamp, deps.recentLimit),
    stats: partyStats(slotinOnly(facts, checks), "worker", wallet),
  };
}

/** A worker's internal SlotIn career and trade statistics. `detail` = the worker's own view (individual trades). */
export async function workerHistory(deps: HistoryDeps, wallet: string, detail: boolean) {
  const snapshot = await deps.history.snapshot();
  const { career, stats } = await workerCareerAt(deps, wallet, snapshot);
  return {
    snapshot: { blockNumber: snapshot.blockNumber, timestamp: snapshot.timestamp.toString() },
    wallet: getAddress(wallet),
    stats,
    // others see aggregates only (§9-7, 2026-11-28): no individual trades
    career: detail ? career : { ...career, recent: [], unverified: [] },
    unverifiedCount: career.unverified.length,
    detail,
  };
}

/** An employer's trade statistics; `detail` adds the employer's own recent jobs. */
export async function employerHistory(deps: HistoryDeps, wallet: string, detail: boolean) {
  const chain = deps.history;
  const snapshot = await chain.snapshot();
  const events = await chain.escrowEvents({ names: ["JobCreated", "WorkerHired", "DisputeRaised", "JobFinalized"], employer: wallet }, snapshot.blockNumber);
  const facts = jobFacts(events);
  const checks = await postingChecks(deps, facts);
  const own = slotinOnly(facts, checks);
  const recent = detail
    ? own
        .filter((f) => f.created !== null)
        .sort((a, b) => b.created!.blockNumber - a.created!.blockNumber || b.created!.logIndex - a.created!.logIndex)
        .slice(0, deps.recentLimit)
        .map((f) => {
          const c = checks.get(f.jobId)!;
          return {
            jobId: f.jobId,
            postingId: c.postingId,
            title: c.title,
            termsVerified: c.ok,
            wage: f.created!.args.wage!,
            workStart: f.created!.args.workStart!,
            workEnd: f.created!.args.workEnd!,
            workCategoryCode: Number(f.created!.args.workCategoryCode),
            worker: f.hired?.args.worker ?? null,
            state: f.finalized?.args.completionType ?? (f.dispute !== null ? "DISPUTED" : f.hired !== null ? "HIRED" : "RECRUITING"),
          };
        })
    : [];
  return {
    snapshot: { blockNumber: snapshot.blockNumber, timestamp: snapshot.timestamp.toString() },
    wallet: getAddress(wallet),
    stats: partyStats(own, "employer", wallet),
    extra: employerExtra(own, wallet),
    unverifiedCount: [...checks.values()].filter((c) => !c.ok).length,
    recent,
    detail,
  };
}

/** SLOT amount for display (18 decimals). */
export const slot = (wei: string | null | undefined) => (wei == null ? "-" : `${formatUnits(wei, 18)} SLOT`);
