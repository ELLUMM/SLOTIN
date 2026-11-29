/**
 * Job postings, applications and hiring checks (IMPLEMENTATION_PLAN stage 12, MVP M3; DECISIONS.md §15.9).
 * Job state (status, worker, offer nonce, wage, times) is read from JobEscrow on request and never stored.
 *
 * Qualification (DECISIONS.md §15.9, §16 C; shared/matching/qualify.ts): the worker's CareerSBT must be ACTIVE (base
 * eligibility, always verified); on top, the posting's conditions from its HASHED terms — SBT months in the
 * posting's category >= externalMonthsMin and/or SlotIn settled trades in the category >= slotinCountMin
 * (combine AND / OR; 0 = not used). Outcomes QUALIFIED / NOT_QUALIFIED / UNVERIFIABLE: a failed chain read is never
 * counted as 0 and an unverifiable judgment never allows applying or hiring (503 QUALIFICATION_UNVERIFIABLE).
 * Checked when applying, in the applicant list, in the hire check and before a sponsored hireWorker. Backend check
 * only: calling JobEscrow directly (own gas) bypasses it (known limit). The DB condition columns are copies of
 * the hashed terms; a difference is an integrity error. recentWorkWithinDays is refused (display-only policy;
 * terms schema v1 still defines it for hash compatibility).
 *
 * Employer (EMPLOYER, approved workplace, on-chain employer role):
 *   POST /postings                        { workplaceId, title, wage, workStart, workEnd, externalMonthsMin,
 *                                           slotinCountMin?, combine?, workLocation?, breakMinutes?, duties? }
 *                                           -> draft + createJob values
 *   POST /postings/:id/activate           { txHash } (JobCreated of this posting in that transaction; the
 *                                           draft is linked to its earliest valid FUNDED job, deposit.ts)
 *   POST /postings/:id/recover            no body: finds the draft's deposit on chain and links it (idempotent):
 *                                           ACTIVE / PENDING (in flight or confirming) / NOT_DEPOSITED (safe to
 *                                           deposit) / EXPIRED (work started) / BLOCKED (jobs not activatable)
 *   GET  /employer/postings               own postings (drafts included, with their deposit attempts from the DB)
 *   GET  /employer/unlinked-jobs          own on-chain jobs linked to no posting that still hold a deposit, with
 *                                           the refund the contract allows now (cancelJob / expireJob)
 *   GET  /postings/:id/applications       applicants with their current qualification
 *   POST /postings/:id/hire-check         { workerId } re-verification right before hireWorker
 * Worker (WORKER + linked wallet):
 *   POST /postings/:id/applications       apply (qualification checked)
 *   GET  /applications                    own applications with the job state
 *   GET  /postings/eligibility            own judgment for every open posting (one read of the worker's data)
 *   GET  /postings/:id/eligibility        own judgment for one posting
 * Any signed-in user:
 *   GET  /postings                        active postings with on-chain state
 *   GET  /postings/:id                    detail (drafts: owner only) with the integrity check
 */
import { Router } from "express";
import { getAddress, keccak256 } from "ethers";
import { z } from "zod";
import { conditionsOf, EXTERNAL_MONTHS_MAX, SLOTIN_COUNT_MAX } from "../../../../shared/matching/qualify.js";
import { buildTermsDocument, canonicalTermsJson, computeTermsHash, generateSalt, parseCanonicalTerms, TermsValidationError, type TermsDocument } from "../../../../shared/terms/terms.js";
import { termsIntegrityProblems } from "../../../../shared/terms/integrity.js";
import { currentUser, requireAuth, requireRole, requireWallet } from "../../auth/middleware.js";
import type { CareerChain } from "../../chain/career.js";
import type { HistoryChain } from "../../chain/history.js";
import { type Qualification, QualificationReader } from "./qualification.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { JobChain, OnchainJob } from "../../chain/jobs.js";
import type { JobPosting } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { idParam, invalidState, iso, isUniqueViolation, notFound, parse, type ReviewDeps, text } from "../common.js";
import { requireApprovedWorkplace } from "../workplaces/service.js";
import { chainView, draftAttempts, draftDeposit, draftTermsHash, judgeJobs, recoverDraft, type RecoverResult } from "./deposit.js";

export interface PostingDeps extends ReviewDeps {
  jobs: JobChain;
  career: CareerChain;
  /** trade history reads for the SlotIn condition (absent only in tests without a chain) */
  history?: HistoryChain;
  confirmations: number;
  /** re-checks an unclear relay outcome (relay service; absent without sponsoring) */
  refreshRelay?: (r: import("../../generated/prisma/client.ts").RelayRequest) => Promise<import("../../generated/prisma/client.ts").RelayRequest>;
}

const FINISHED = ["PAID", "CANCELLED", "REFUNDED"];

const uintString = z.union([z.string().regex(/^(0|[1-9][0-9]{0,77})$/), z.number().int().nonnegative()]).transform(String);
const createBody = z
  .object({
    workplaceId: z.number().int().positive(),
    title: text(100),
    workLocation: text(200).optional(),
    wage: uintString,
    workStart: uintString,
    workEnd: uintString,
    breakMinutes: z.number().int().min(0).max(1440).optional(),
    duties: text(1000).optional(),
    externalMonthsMin: z.number().int().min(0).max(EXTERNAL_MONTHS_MAX),
    slotinCountMin: z.number().int().min(0).max(SLOTIN_COUNT_MAX).optional(),
    combine: z.enum(["AND", "OR"]).optional(),
  })
  .strict(); // recentWorkWithinDays is refused: never a hiring condition (display only, DECISIONS.md §16)
const txBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });
const hireBody = z.object({ workerId: z.number().int().positive() });

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Double integrity check (shared/terms/integrity.ts). */
export function integrityProblems(doc: TermsDocument, json: string, job: Pick<OnchainJob, "employer" | "wage" | "workStart" | "workEnd" | "workCategoryCode" | "termsHash">, jobs: Pick<JobChain, "escrow" | "chainId">): string[] {
  return termsIntegrityProblems(json, job, jobs, keccak256, doc);
}

/** The DB condition columns must equal the hashed terms' qualification (the terms text is authoritative). */
export function conditionCopyProblems(p: Pick<JobPosting, "externalMonthsMin" | "slotinCountMin" | "qualificationCombine">, doc: TermsDocument): string[] {
  const q = doc.qualification;
  const out: string[] = [];
  if (String(p.externalMonthsMin) !== q.externalMonthsMin) out.push("externalMonthsMin (DB copy)");
  if (String(p.slotinCountMin) !== q.slotinCountMin) out.push("slotinCountMin (DB copy)");
  if (p.qualificationCombine !== q.combine) out.push("combine (DB copy)");
  return out;
}

/** Throws unless the judgment is QUALIFIED: 409 NOT_QUALIFIED, or 503 QUALIFICATION_UNVERIFIABLE (never allowed). */
export function requireQualified(q: Qualification, who: string): void {
  if (q.verdict === "UNVERIFIABLE") throw new AppError(503, "QUALIFICATION_UNVERIFIABLE", `${who} qualification could not be verified on-chain now; try again later`);
  if (q.verdict === "NOT_QUALIFIED") throw new AppError(409, "NOT_QUALIFIED", `${who} do(es) not meet the conditions of this posting (${q.reason})`);
}

/** The error of an activation that could not link (same states as POST /postings/:id/recover). */
function recoverError(r: RecoverResult): AppError {
  if (r.state === "PENDING") return new AppError(409, "TX_PENDING", `Waiting: ${r.reason}`);
  if (r.state === "EXPIRED") return new AppError(409, "DRAFT_EXPIRED", r.reason);
  return invalidState(r.reason);
}

/** Judges one worker for one posting with a reader of this request. */
export function judgePosting(reader: QualificationReader, wallet: string | null, p: Pick<JobPosting, "termsJson">) {
  const doc = parseCanonicalTerms(p.termsJson);
  return reader.evaluate(wallet, conditionsOf(doc.qualification), Number(doc.workCategoryCode));
}

export function postingRoutes(deps: PostingDeps): Router {
  const router = Router();
  const { db, jobs } = deps;
  const auth = requireAuth(deps);
  const employer = [auth, requireRole("EMPLOYER"), requireWallet()];
  const worker = [auth, requireRole("WORKER"), requireWallet()];

  const docOf = (p: JobPosting) => parseCanonicalTerms(p.termsJson);
  const reader = () => new QualificationReader(deps);
  /** terms vs. chain (hash and values) + DB condition copies vs. terms */
  const postingProblems = (p: JobPosting, doc: TermsDocument, job: OnchainJob) => [...integrityProblems(doc, p.termsJson, job, jobs), ...conditionCopyProblems(p, doc)];
  const jobOf = async (p: JobPosting) => (p.chainJobId === null ? null : await chainRead(() => jobs.getJob(BigInt(p.chainJobId!))));

  async function view(p: JobPosting, opts: { terms?: boolean } = {}) {
    const doc = docOf(p);
    const job = await jobOf(p);
    const now = await chainRead(() => jobs.latestBlockTime());
    const problems = job === null ? null : postingProblems(p, doc, job);
    const owner = await db.workplace.findUnique({ where: { id: p.workplaceId }, select: { ownerId: true } });
    return {
      id: p.id,
      workplaceId: p.workplaceId,
      employerUserId: owner?.ownerId ?? null,
      title: p.title,
      workplaceName: p.workplaceName,
      workLocation: p.workLocation,
      breakMinutes: p.breakMinutes,
      duties: p.duties,
      workCategoryCode: Number(doc.workCategoryCode),
      externalMonthsMin: p.externalMonthsMin,
      // hiring conditions as hashed in the terms (authoritative)
      conditions: conditionsOf(doc.qualification),
      termsHash: keccak256(new TextEncoder().encode(p.termsJson)),
      // displayed values come from the chain once active
      wage: (job?.wage ?? BigInt(p.wage)).toString(),
      workStart: (job?.workStart ?? p.workStart).toString(),
      workEnd: (job?.workEnd ?? p.workEnd).toString(),
      chainJobId: p.chainJobId,
      activatedAt: iso(p.activatedAt),
      job: job && { status: job.status, worker: job.worker, offerNonce: job.offerNonce, employer: job.employer },
      integrity: problems === null ? null : { ok: problems.length === 0, problems },
      open: job !== null && job.status === "FUNDED" && now < job.workStart && problems!.length === 0,
      ...(opts.terms ? { termsJson: p.termsJson } : {}),
    };
  }

  /** An active posting whose on-chain job passes the integrity check, still recruiting. */
  async function openPosting(id: number) {
    const p = await db.jobPosting.findUnique({ where: { id } });
    if (p === null || p.chainJobId === null) throw notFound();
    const job = (await jobOf(p))!;
    const problems = postingProblems(p, docOf(p), job);
    if (problems.length > 0) throw new AppError(409, "TERMS_INTEGRITY_FAILED", `Posting terms do not match the chain: ${problems.join(", ")}`);
    if (job.status !== "FUNDED" || (await chainRead(() => jobs.latestBlockTime())) >= job.workStart) throw invalidState("This posting is not recruiting");
    return { p, job };
  }

  async function ownPosting(userId: number, id: number) {
    const p = await db.jobPosting.findUnique({ where: { id }, include: { workplace: true } });
    if (p === null || p.workplace.ownerId !== userId) throw notFound();
    return p;
  }

  // ------------------------------------------------------------------------------------- employer
  router.post("/postings", ...employer, async (req, res) => {
    const user = currentUser(res);
    const b = parse(createBody, req.body);
    const { workplace, approved } = await requireApprovedWorkplace(deps, user, b.workplaceId);
    const now = await chainRead(() => jobs.latestBlockTime());
    if (BigInt(b.workStart) <= now) throw new AppError(400, "VALIDATION_ERROR", "workStart must be in the future (chain time)");
    if (BigInt(b.workEnd) <= BigInt(b.workStart)) throw new AppError(400, "VALIDATION_ERROR", "workEnd must be after workStart");
    if (BigInt(b.wage) === 0n) throw new AppError(400, "VALIDATION_ERROR", "wage must be positive");
    let doc: TermsDocument;
    try {
      doc = buildTermsDocument({
        chainId: jobs.chainId,
        escrow: jobs.escrow,
        employer: user.walletAddress!,
        wage: b.wage,
        workStart: b.workStart,
        workEnd: b.workEnd,
        workCategoryCode: approved.workCategoryCode, // fixed to the workplace's approved industry
        workplaceName: approved.name,
        workLocation: b.workLocation ?? approved.address,
        title: b.title,
        ...(b.breakMinutes === undefined ? {} : { breakMinutes: b.breakMinutes }),
        qualification: { externalMonthsMin: b.externalMonthsMin, slotinCountMin: b.slotinCountMin ?? 0, combine: b.combine ?? "AND" },
        ...(b.duties === undefined ? {} : { duties: b.duties }),
        salt: generateSalt(),
      });
    } catch (e) {
      if (e instanceof TermsValidationError) throw new AppError(400, "VALIDATION_ERROR", e.message);
      throw e;
    }
    const json = canonicalTermsJson(doc);
    const p = await db.jobPosting.create({
      data: {
        workplaceId: workplace.id,
        wage: doc.wage,
        workStart: BigInt(doc.workStart),
        workEnd: BigInt(doc.workEnd),
        termsJson: json,
        termsSalt: doc.salt,
        termsSchemaVersion: doc.schemaVersion,
        title: doc.title,
        workplaceName: doc.workplaceName,
        workLocation: doc.workLocation,
        breakMinutes: doc.breakMinutes === undefined ? null : Number(doc.breakMinutes),
        duties: doc.duties ?? null,
        externalMonthsMin: Number(doc.qualification.externalMonthsMin),
        slotinCountMin: Number(doc.qualification.slotinCountMin),
        qualificationCombine: doc.qualification.combine,
      },
    });
    res.status(201).json({
      posting: await view(p, { terms: true }),
      createJob: { escrow: jobs.escrow, wage: doc.wage, workStart: doc.workStart, workEnd: doc.workEnd, workCategoryCode: Number(doc.workCategoryCode), termsHash: computeTermsHash(doc, keccak256) },
    });
  });

  router.post("/postings/:id/activate", ...employer, async (req, res) => {
    const user = currentUser(res);
    const id = idParam(req);
    const { txHash } = parse(txBody, req.body);
    const p = await db.jobPosting.findUnique({ where: { id } });
    if (p === null) throw notFound();
    const { approved } = await requireApprovedWorkplace(deps, user, p.workplaceId);
    if (p.chainJobId !== null) throw invalidState("This posting is already active");
    const doc = docOf(p);
    if (doc.workCategoryCode !== String(approved.workCategoryCode)) throw new AppError(409, "WORK_CATEGORY_MISMATCH", "The workplace's approved industry changed");
    const receipt = await chainRead(() => jobs.receipt(txHash));
    if (receipt === null) throw new AppError(409, "TX_PENDING", "The transaction is not mined yet");
    if (receipt.status !== 1) throw new AppError(409, "TX_FAILED", "The transaction failed");
    if (receipt.confirmations < deps.confirmations) throw new AppError(409, "TX_PENDING", "Waiting for confirmations");
    // this posting's own JobCreated event inside the transaction (one tx may create several jobs)
    const hash = keccak256(new TextEncoder().encode(p.termsJson)).toLowerCase();
    const ev = receipt.jobsCreated.find((e) => e.termsHash === hash);
    if (ev === undefined) throw new AppError(409, "JOB_NOT_FOUND", "No JobCreated event of this posting in the transaction");
    const job = await chainRead(() => jobs.getJob(ev.jobId));
    const problems = integrityProblems(doc, p.termsJson, { ...ev }, jobs);
    if (!same(ev.employer, user.walletAddress!)) problems.push("employer (not your wallet)");
    problems.push(...integrityProblems(doc, p.termsJson, job, jobs).map((x) => `${x} (current)`));
    problems.push(...conditionCopyProblems(p, doc));
    if (problems.length > 0) throw new AppError(409, "TERMS_INTEGRITY_FAILED", `The job does not match the posting: ${[...new Set(problems)].join(", ")}`);
    if (job.status !== "FUNDED") throw invalidState(`The job is ${job.status}, not FUNDED`);
    // the same rule as recovery: the earliest valid FUNDED job of the draft (normally this one), before workStart
    const r = await recoverDraft(deps, p, user.walletAddress!, [{ jobId: ev.jobId, txHash: txHash.toLowerCase(), blockNumber: receipt.blockNumber, confirmations: receipt.confirmations, event: ev }]);
    if (r.state !== "ACTIVE") throw recoverError(r);
    res.json({ posting: await view(await db.jobPosting.findUniqueOrThrow({ where: { id } }), { terms: true }), recovery: r });
  });

  router.post("/postings/:id/recover", ...employer, async (req, res) => {
    const user = currentUser(res);
    const p = await ownPosting(user.id, idParam(req));
    if (p.chainJobId === null) {
      const { approved } = await requireApprovedWorkplace(deps, user, p.workplaceId);
      if (docOf(p).workCategoryCode !== String(approved.workCategoryCode)) throw new AppError(409, "WORK_CATEGORY_MISMATCH", "The workplace's approved industry changed");
    }
    const r = await recoverDraft(deps, p, user.walletAddress!);
    res.json({ recovery: r, posting: await view(await db.jobPosting.findUniqueOrThrow({ where: { id: p.id } }), { terms: true }) });
  });

  router.get("/employer/unlinked-jobs", ...employer, async (_req, res) => {
    const user = currentUser(res);
    const wallet = user.walletAddress!;
    const chain = await chainView(jobs, wallet);
    const own = await db.jobPosting.findMany({ where: { workplace: { ownerId: user.id } } });
    const byHash = new Map(own.map((p) => [draftTermsHash(p), p]));
    // a draft's link candidate (activation will link it) is not "unlinked": it is the deposit in progress
    const reserved = new Set<string>();
    for (const p of own.filter((x) => x.chainJobId === null)) {
      const d = await draftDeposit(deps, p, wallet, chain);
      if (d.jobs.length === 0 || d.expired) continue;
      const { confirmed } = await judgeJobs(deps, p, wallet, d);
      const pick = confirmed.find((j) => j.problems.length === 0 && j.linkedTo === null && j.job.status === "FUNDED");
      if (pick !== undefined) reserved.add(pick.jobId.toString());
    }
    const out = [];
    let finished = 0;
    let confirming = 0;
    for (const e of chain.created) {
      const id = e.jobId.toString();
      if (reserved.has(id)) continue;
      if (chain.head.number - e.blockNumber + 1 < deps.confirmations) {
        confirming++; // shown once confirmed (it may still become a draft's link)
        continue;
      }
      if ((await db.jobPosting.findUnique({ where: { chainJobId: id }, select: { id: true } })) !== null) continue;
      const job = await chainRead(() => jobs.getJob(e.jobId));
      if (!same(job.employer, wallet)) continue;
      if (FINISHED.includes(job.status)) {
        finished++; // the deposit was already paid out or returned: nothing to recover
        continue;
      }
      const p = byHash.get(e.termsHash);
      const started = chain.head.timestamp >= job.workStart;
      const reason = p === undefined ? "UNKNOWN_TERMS" : started && p.chainJobId === null ? "DRAFT_EXPIRED" : p.chainJobId !== null || [...reserved].some((r) => chain.created.find((c) => c.jobId.toString() === r)?.termsHash === e.termsHash) ? "DUPLICATE" : "NOT_ACTIVATABLE";
      const action = job.status === "FUNDED" || job.status === "OFFERED" ? (started ? "expireJob" : "cancelJob") : null;
      out.push({
        jobId: id,
        txHash: e.txHash,
        blockNumber: e.blockNumber,
        status: job.status,
        wage: job.wage.toString(),
        workStart: job.workStart.toString(),
        workEnd: job.workEnd.toString(),
        postingId: p?.id ?? null,
        postingTitle: p?.title ?? null,
        postingActive: p !== undefined && p.chainJobId !== null,
        reason,
        action,
      });
    }
    res.json({ jobs: out, finished, confirming, chainTime: chain.head.timestamp.toString(), latestBlock: chain.head.number });
  });

  router.get("/employer/postings", ...employer, async (_req, res) => {
    const user = currentUser(res);
    const rows = await db.jobPosting.findMany({ where: { workplace: { ownerId: user.id } }, orderBy: { id: "desc" } });
    res.json({
      postings: await Promise.all(
        rows.map(async (p) => {
          const v = await view(p);
          if (p.chainJobId !== null) return v;
          // drafts: their sponsored deposit attempts as recorded (DB only; the screen recovers drafts with one)
          const attempts = (await draftAttempts(db, user.walletAddress!, draftTermsHash(p))).map((r) => ({ relayId: r.id, status: r.status, txHash: r.txHash, requestedAt: r.requestedAt.toISOString() }));
          return { ...v, depositAttempts: attempts };
        }),
      ),
    });
  });

  router.get("/postings/:id/applications", ...employer, async (req, res) => {
    const p = await ownPosting(currentUser(res).id, idParam(req));
    const apps = await db.application.findMany({ where: { postingId: p.id }, include: { worker: true }, orderBy: { id: "asc" } });
    const job = await jobOf(p);
    const r = reader(); // one block and one read per applicant for the whole list
    res.json({
      applications: await Promise.all(
        apps.map(async (a) => ({
          id: a.id,
          workerId: a.workerId,
          wallet: a.worker.walletAddress,
          appliedAt: a.createdAt.toISOString(),
          qualification: await judgePosting(r, a.worker.walletAddress, p),
          offered: job !== null && a.worker.walletAddress !== null && same(job.worker, a.worker.walletAddress),
        })),
      ),
      // an offered address that is not an applicant (JobEscrow cannot check this)
      offeredNonApplicant: job !== null && job.worker !== "0x0000000000000000000000000000000000000000" && !apps.some((a) => a.worker.walletAddress !== null && same(a.worker.walletAddress, job.worker)),
    });
  });

  router.post("/postings/:id/hire-check", ...employer, async (req, res) => {
    const user = currentUser(res);
    const p0 = await ownPosting(user.id, idParam(req));
    await requireApprovedWorkplace(deps, user, p0.workplaceId);
    const { workerId } = parse(hireBody, req.body);
    const { p, job } = await openPosting(p0.id);
    const a = await db.application.findUnique({ where: { postingId_workerId: { postingId: p.id, workerId } }, include: { worker: true } });
    if (a === null) throw new AppError(409, "NOT_AN_APPLICANT", "This worker did not apply to the posting");
    const q = await judgePosting(reader(), a.worker.walletAddress, p);
    requireQualified(q, "The worker");
    res.json({ ok: true, hireWorker: { escrow: jobs.escrow, jobId: p.chainJobId, worker: getAddress(a.worker.walletAddress!) }, offerNonce: job.offerNonce, qualification: q });
  });

  // ------------------------------------------------------------------------------------- worker
  router.post("/postings/:id/applications", ...worker, async (req, res) => {
    const user = currentUser(res);
    const { p } = await openPosting(idParam(req));
    const q = await judgePosting(reader(), user.walletAddress, p);
    requireQualified(q, "You");
    try {
      const a = await db.application.create({ data: { postingId: p.id, workerId: user.id } });
      res.status(201).json({ application: { id: a.id, postingId: p.id, appliedAt: a.createdAt.toISOString() }, qualification: q });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError(409, "ALREADY_APPLIED", "You already applied to this posting");
      throw e;
    }
  });

  router.get("/applications", ...worker, async (_req, res) => {
    const user = currentUser(res);
    const apps = await db.application.findMany({ where: { workerId: user.id }, include: { posting: true }, orderBy: { id: "desc" } });
    res.json({
      applications: await Promise.all(
        apps.map(async (a) => {
          const v = await view(a.posting);
          return { id: a.id, appliedAt: a.createdAt.toISOString(), posting: v, offeredToMe: v.job !== null && same(v.job.worker, user.walletAddress!) };
        }),
      ),
    });
  });

  // the worker's own judgment for every open posting: the worker's SBT / history are read once for all
  router.get("/postings/eligibility", ...worker, async (_req, res) => {
    const user = currentUser(res);
    const r = reader();
    const rows = await db.jobPosting.findMany({ where: { chainJobId: { not: null } }, orderBy: { id: "desc" } });
    const out: Record<number, Qualification> = {};
    for (const p of rows) out[p.id] = await judgePosting(r, user.walletAddress, p);
    res.json({ eligibility: out, basis: await r.basis() });
  });

  router.get("/postings/:id/eligibility", ...worker, async (req, res) => {
    const p = await db.jobPosting.findUnique({ where: { id: idParam(req) } });
    if (p === null || p.chainJobId === null) throw notFound();
    res.json({ qualification: await judgePosting(reader(), currentUser(res).walletAddress, p) });
  });

  // ------------------------------------------------------------------------------------- everyone
  router.get("/postings", auth, async (_req, res) => {
    const rows = await db.jobPosting.findMany({ where: { chainJobId: { not: null } }, orderBy: { id: "desc" } });
    res.json({ postings: await Promise.all(rows.map((p) => view(p))) });
  });

  router.get("/postings/:id", auth, async (req, res) => {
    const p = await db.jobPosting.findUnique({ where: { id: idParam(req) }, include: { workplace: true } });
    if (p === null || (p.chainJobId === null && p.workplace.ownerId !== currentUser(res).id)) throw notFound();
    res.json({ posting: await view(p, { terms: true }) });
  });

  return router;
}
