/**
 * Which JobEscrow actions a user can take right now (DECISIONS.md §3–§7, IMPLEMENTATION_PLAN 14단계).
 * Mirrors the contract's conditions so the screens show only buttons that can succeed; the contract stays the
 * final authority (a block mined later can still cross a time boundary). Time = latest block time (§9-10).
 * Nonces come from the same fresh read: offer = getJob().offerNonce, cancellation = getJob().cancelNonce
 * (answerable request = pendingCancellationRequester), settlement = pendingSettlement().nonce.
 */
export type JobStatusName = "NONE" | "FUNDED" | "OFFERED" | "HIRED" | "DISPUTED" | "PAID" | "CANCELLED" | "REFUNDED";
export type Outcome = "PAY_WORKER" | "REFUND_EMPLOYER";

export interface JobState {
  status: JobStatusName;
  employer: string;
  worker: string;
  workStart: bigint;
  workEnd: bigint;
  offerNonce: number;
  cancelRequester: string;
  cancelNonce: bigint;
}

export interface JobReads {
  job: JobState;
  /** latest block time (s) */
  now: bigint;
  /** workEnd + DISPUTE_WINDOW (paymentDeadline) */
  deadline: bigint;
  /** pendingCancellationRequester(jobId) */
  pendingCancellationRequester: string;
  /** pendingSettlement(jobId) */
  pendingSettlement: { proposer: string; nonce: bigint; outcome: Outcome | "NONE" };
}

export type JobAction =
  | { name: "withdrawOffer"; args: [number] }
  | { name: "cancelJob"; args: [] }
  | { name: "expireJob"; args: [] }
  | { name: "acceptHire"; args: [number] } // + termsHash computed by the worker
  | { name: "rejectOffer"; args: [number] }
  | { name: "requestCancellation"; args: [] }
  | { name: "agreeCancellation"; args: [bigint] }
  | { name: "rejectCancellation"; args: [bigint] }
  | { name: "approveCompletion"; args: [] }
  | { name: "claimPayment"; args: [] }
  | { name: "raiseDispute"; args: [] }
  | { name: "proposeSettlement"; args: [Outcome] }
  | { name: "agreeSettlement"; args: [bigint, Outcome] }
  | { name: "rejectSettlement"; args: [bigint] }
  | { name: "withdrawSettlement"; args: [bigint] };

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Actions `me` can take now. hireWorker is handled by the applicant list (needs the re-check API). */
export function availableActions(r: JobReads, me: string): JobAction[] {
  const { job, now } = r;
  const isEmployer = same(me, job.employer);
  const isWorker = job.worker !== ZERO_ADDRESS && same(me, job.worker);
  const beforeStart = now < job.workStart;
  const out: JobAction[] = [];
  switch (job.status) {
    case "FUNDED":
    case "OFFERED":
      if (isEmployer) {
        if (job.status === "OFFERED" && beforeStart) out.push({ name: "withdrawOffer", args: [job.offerNonce] });
        if (beforeStart) out.push({ name: "cancelJob", args: [] });
        else out.push({ name: "expireJob", args: [] });
      }
      if (job.status === "OFFERED" && isWorker && beforeStart) {
        out.push({ name: "acceptHire", args: [job.offerNonce] }, { name: "rejectOffer", args: [job.offerNonce] });
      }
      break;
    case "HIRED": {
      if (!isEmployer && !isWorker) break;
      const pending = r.pendingCancellationRequester;
      if (beforeStart) {
        if (job.cancelRequester === ZERO_ADDRESS) out.push({ name: "requestCancellation", args: [] });
        else if (pending !== ZERO_ADDRESS && !same(pending, me)) {
          out.push({ name: "agreeCancellation", args: [job.cancelNonce] }, { name: "rejectCancellation", args: [job.cancelNonce] });
        }
      }
      if (isEmployer && now >= job.workEnd && now < r.deadline) out.push({ name: "approveCompletion", args: [] });
      if (isEmployer && now >= job.workStart && now < r.deadline) out.push({ name: "raiseDispute", args: [] });
      if (isWorker && now >= r.deadline) out.push({ name: "claimPayment", args: [] });
      break;
    }
    case "DISPUTED": {
      if (!isEmployer && !isWorker) break;
      const s = r.pendingSettlement;
      if (s.outcome === "NONE") out.push({ name: "proposeSettlement", args: ["PAY_WORKER"] }, { name: "proposeSettlement", args: ["REFUND_EMPLOYER"] });
      else if (same(s.proposer, me)) out.push({ name: "withdrawSettlement", args: [s.nonce] });
      else out.push({ name: "agreeSettlement", args: [s.nonce, s.outcome] }, { name: "rejectSettlement", args: [s.nonce] });
      break;
    }
    default:
      break;
  }
  return out;
}

/** Actions without a time condition (dispute settlement): still offered when the chain time cannot be read. */
export const TIME_FREE_ACTIONS: readonly JobAction["name"][] = ["proposeSettlement", "agreeSettlement", "rejectSettlement", "withdrawSettlement"];
/** Actions allowed only before workStart: offered until the chain time reaches it (a warning shortly before). */
export const BEFORE_START_ACTIONS: readonly JobAction["name"][] = ["withdrawOffer", "cancelJob", "acceptHire", "rejectOffer", "requestCancellation", "agreeCancellation", "rejectCancellation"];

/** availableActions when the chain time is unknown: only the actions that do not depend on it. */
export function actionsWithoutTime(r: Omit<JobReads, "now">, me: string): JobAction[] {
  return availableActions({ ...r, now: 0n }, me).filter((a) => TIME_FREE_ACTIONS.includes(a.name));
}

export const ACTION_LABEL: Record<JobAction["name"], string> = {
  withdrawOffer: "채용 제안 철회",
  cancelJob: "채용 전 공고 취소 (예치금 반환)",
  expireJob: "미채용 만료 처리 (예치금 반환)",
  acceptHire: "채용 제안 수락",
  rejectOffer: "채용 제안 거절",
  requestCancellation: "상호 취소 요청",
  agreeCancellation: "상호 취소 동의 (예치금 반환)",
  rejectCancellation: "상호 취소 거절",
  approveCompletion: "근무 완료 승인·급여 지급",
  claimPayment: "무응답 급여 청구",
  raiseDispute: "이의 제기",
  proposeSettlement: "정산안 제안",
  agreeSettlement: "정산안 동의",
  rejectSettlement: "정산안 거절",
  withdrawSettlement: "정산안 철회",
};
export const OUTCOME_LABEL: Record<Outcome, string> = { PAY_WORKER: "근로자에게 전액 지급", REFUND_EMPLOYER: "사업주에게 전액 반환" };
