/**
 * Backend checks applied to sponsored JobEscrow / MockToken calls (DECISIONS.md §9-9: "공고 생성·채용 제안은
 * 기존 Backend 검증 적용"). They mirror what the direct flow checks before the employer's own transaction:
 *   createJob   — the exact values of one of the employer's own draft postings (approved workplace, its
 *                 approved industry, on-chain employer role, terms hash of the stored canonical terms), before
 *                 its workStart (chain time), no job of the draft on chain and no earlier attempt that may still
 *                 execute (deposit.ts; re-checked in the send queue), token balance >= wage
 *   approve     — spender = JobEscrow and amount = 0 (always allowed: withdrawing an approval) or the wage of
 *                 one of the employer's own drafts that may still be deposited (deposit.ts), balance >= amount
 *   hireWorker  — the posting of that job is the employer's, still recruiting, terms intact (and DB condition
 *                 copies), the address is an applicant's linked wallet and the applicant is QUALIFIED now
 *                 (ACTIVE SBT + the posting's AND/OR conditions; unverifiable = refused)
 *   acceptHire  — the accepting worker's CareerSBT is ACTIVE now (base eligibility only, decision 2026-11-28): no or
 *                 revoked credential = refused, unreadable = refused; months / SlotIn counts / AND-OR are NOT
 *                 re-judged at acceptance (they were judged at applying and at the offer). Once hired, later
 *                 revocations or career changes do not affect the trade. A worker paying their own gas can call
 *                 JobEscrow directly and bypass this check (documented limit).
 */
import { keccak256 } from "ethers";
import { parseCanonicalTerms } from "../../../../shared/terms/terms.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { User } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { requireApprovedWorkplace } from "../workplaces/service.js";
import { conditionCopyProblems, integrityProblems, judgePosting, type PostingDeps, requireQualified } from "./routes.js";
import { QualificationReader } from "./qualification.js";
import { chainView, type CreateJobGate, type DepositDeps, draftDeposit, requireNoDeposit } from "./deposit.js";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const refuse = (msg: string) => new AppError(409, "RELAY_CHECK_FAILED", msg);

type Deps = Pick<PostingDeps, "db" | "roles" | "jobs" | "career" | "history" | "log">;
/** createJob / approve also judge the draft's deposit (confirmations; relay outcomes re-checked, never re-sent) */
type DepositCheckDeps = Deps & Pick<DepositDeps, "confirmations" | "refreshRelay">;

async function ownDrafts(deps: Deps, user: User) {
  return deps.db.jobPosting.findMany({ where: { chainJobId: null, workplace: { ownerId: user.id } } });
}

async function requireBalance(deps: Deps, user: User, amount: bigint) {
  const balance = await chainRead(() => deps.jobs.tokenBalance(user.walletAddress!));
  if (balance < amount) throw new AppError(409, "INSUFFICIENT_BALANCE", `Your token balance (${balance}) is below the amount (${amount})`);
}

export async function checkCreateJob(deps: DepositCheckDeps, user: User, a: { wage: bigint; workStart: bigint; workEnd: bigint; workCategoryCode: bigint; termsHash: string }): Promise<{ postingId: number; gate: CreateJobGate }> {
  for (const p of await ownDrafts(deps, user)) {
    if (BigInt(p.wage) !== a.wage || p.workStart !== a.workStart || p.workEnd !== a.workEnd) continue;
    if (keccak256(new TextEncoder().encode(p.termsJson)).toLowerCase() !== a.termsHash.toLowerCase()) continue;
    const { approved } = await requireApprovedWorkplace(deps, user, p.workplaceId);
    const doc = parseCanonicalTerms(p.termsJson);
    if (BigInt(doc.workCategoryCode) !== a.workCategoryCode || approved.workCategoryCode !== Number(doc.workCategoryCode)) {
      throw new AppError(409, "WORK_CATEGORY_MISMATCH", "The workplace's approved industry changed");
    }
    // idempotency: one deposit per draft (its termsHash carries the draft's own salt)
    // a complete log read (no remembered ranges): this decides whether a new deposit is allowed
    const d = await draftDeposit(deps, p, user.walletAddress!, await chainView(deps.jobs, user.walletAddress!, { fresh: true }));
    requireNoDeposit(d);
    await requireBalance(deps, user, a.wage);
    return { postingId: p.id, gate: { termsHash: d.termsHash, clearedIds: d.clearedIds } };
  }
  throw refuse("createJob does not match any of your draft postings");
}

export async function checkApprove(deps: DepositCheckDeps, user: User, a: { spender: string; amount: bigint }) {
  if (!same(a.spender, deps.jobs.escrow)) throw refuse("approve is sponsored for JobEscrow only");
  if (a.amount === 0n) return; // withdrawing an approval is always allowed (balance and drafts are not checked)
  const drafts = (await ownDrafts(deps, user)).filter((d) => BigInt(d.wage) === a.amount);
  if (drafts.length === 0) throw refuse("approve only the wage of one of your draft postings (or 0)");
  await requireApprovedWorkplace(deps, user, drafts[0].workplaceId);
  // an approval is sponsored only for a draft that may still be deposited (no job, nothing in flight, not expired)
  const view = await chainView(deps.jobs, user.walletAddress!, { fresh: true });
  let first: unknown = null;
  for (const p of drafts) {
    try {
      requireNoDeposit(await draftDeposit(deps, p, user.walletAddress!, view));
      await requireBalance(deps, user, a.amount);
      return;
    } catch (e) {
      if (!(e instanceof AppError) || e.status === 503) throw e;
      first ??= e;
    }
  }
  throw first;
}

export async function checkAccept(deps: Deps, user: User) {
  const q = await new QualificationReader(deps).evaluate(user.walletAddress, { externalMonthsMin: 0, slotinCountMin: 0, combine: "AND" }, 1);
  requireQualified(q, "You");
}

export async function checkHire(deps: Deps, user: User, a: { jobId: bigint; worker: string }) {
  const p = await deps.db.jobPosting.findUnique({ where: { chainJobId: a.jobId.toString() }, include: { workplace: true } });
  if (p === null || p.workplace.ownerId !== user.id) throw refuse("This job is not one of your postings");
  await requireApprovedWorkplace(deps, user, p.workplaceId);
  const job = await chainRead(() => deps.jobs.getJob(a.jobId));
  const doc = parseCanonicalTerms(p.termsJson);
  const problems = [...integrityProblems(doc, p.termsJson, job, deps.jobs), ...conditionCopyProblems(p, doc)];
  if (problems.length > 0) throw new AppError(409, "TERMS_INTEGRITY_FAILED", `Posting terms do not match the chain: ${problems.join(", ")}`);
  if (job.status !== "FUNDED" || (await chainRead(() => deps.jobs.latestBlockTime())) >= job.workStart) throw refuse("This posting is not recruiting");
  const apps = await deps.db.application.findMany({ where: { postingId: p.id }, include: { worker: true } });
  const app = apps.find((x) => x.worker.walletAddress !== null && same(x.worker.walletAddress, a.worker));
  if (app === undefined) throw new AppError(409, "NOT_AN_APPLICANT", "This address is not an applicant of the posting");
  requireQualified(await judgePosting(new QualificationReader(deps), app.worker.walletAddress, p), "The worker");
}
