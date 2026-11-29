/** JobEscrow / MockToken call encoding and shared posting types for the trade screens (MVP: direct sendTx). */
import { Interface } from "ethers";

export const escrowIface = new Interface([
  "function createJob(uint256 wage, uint64 workStart, uint64 workEnd, uint16 workCategoryCode, bytes32 termsHash) returns (uint256)",
  "function hireWorker(uint256 jobId, address worker)",
  "function acceptHire(uint256 jobId, uint32 nonce, bytes32 termsHash)",
  "function rejectOffer(uint256 jobId, uint32 nonce)",
  "function approveCompletion(uint256 jobId)",
  "function withdrawOffer(uint256 jobId, uint32 nonce)",
  "function cancelJob(uint256 jobId)",
  "function expireJob(uint256 jobId)",
  "function requestCancellation(uint256 jobId)",
  "function agreeCancellation(uint256 jobId, uint64 nonce)",
  "function rejectCancellation(uint256 jobId, uint64 nonce)",
  "function claimPayment(uint256 jobId)",
  "function raiseDispute(uint256 jobId)",
  "function proposeSettlement(uint256 jobId, uint8 outcome)",
  "function agreeSettlement(uint256 jobId, uint64 nonce, uint8 outcome)",
  "function rejectSettlement(uint256 jobId, uint64 nonce)",
  "function withdrawSettlement(uint256 jobId, uint64 nonce)",
  "function getJob(uint256 jobId) view returns (tuple(address employer, uint64 workStart, uint8 status, uint8 completionType, uint16 workCategoryCode, address worker, uint64 workEnd, uint32 offerNonce, uint256 wage, bytes32 termsHash, address cancelRequester, uint64 cancelNonce, address proposer, uint64 settlementNonce, uint8 proposedOutcome))",
  "function paymentDeadline(uint256 jobId) view returns (uint256)",
  "function pendingCancellationRequester(uint256 jobId) view returns (address)",
  "function pendingSettlement(uint256 jobId) view returns (address proposer, uint64 nonce, uint8 outcome)",
]);
export const COMPLETION_LABEL = ["", "정상 완료 승인 지급", "무응답 후 지급", "분쟁 정산 지급", "분쟁 정산 반환", "채용 전 취소", "미채용 만료", "상호 취소"];
export const tokenIface = new Interface([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function faucet()",
]);

export const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];
export const JOB_STATUS: Record<string, string> = {
  FUNDED: "모집 중 (급여 예치됨)",
  OFFERED: "채용 제안됨",
  HIRED: "채용 확정",
  DISPUTED: "분쟁 중",
  PAID: "급여 지급 완료",
  CANCELLED: "취소·환불",
  REFUNDED: "환불",
};

export interface Posting {
  id: number;
  /** the posting's employer (for the employer's trade statistics) */
  employerUserId: number | null;
  title: string;
  workplaceName: string;
  workLocation: string;
  breakMinutes: number | null;
  duties: string | null;
  workCategoryCode: number;
  externalMonthsMin: number;
  /** hiring conditions as hashed in the terms (authoritative) */
  conditions: Conditions;
  termsHash: string;
  wage: string;
  workStart: string;
  workEnd: string;
  chainJobId: string | null;
  job: { status: string; worker: string; offerNonce: number; employer: string } | null;
  integrity: { ok: boolean; problems: string[] } | null;
  open: boolean;
  termsJson?: string;
  /** drafts in GET /employer/postings: their sponsored createJob requests as recorded (oldest first) */
  depositAttempts?: { relayId: number; status: string; txHash: string | null; requestedAt: string }[];
}

export interface Conditions {
  externalMonthsMin: number;
  slotinCountMin: number;
  combine: "AND" | "OR";
}
type Cond = { status: "MET" | "NOT_MET" | "UNKNOWN" | "NOT_USED"; required: number; value: number | null };
/** Hiring-condition judgment (aggregates only; DECISIONS.md §16 C). */
export interface Qualification {
  verdict: "QUALIFIED" | "NOT_QUALIFIED" | "UNVERIFIABLE";
  eligible: boolean;
  reason: string | null;
  combine: "AND" | "OR";
  base: { status: "MET" | "NOT_MET" | "UNKNOWN"; credential: string | null };
  external: Cond;
  slotin: Cond & { unverifiedExcluded: number | null };
  basis: { blockNumber: number; timestamp: string } | null;
}
export const QUAL_REASON: Record<string, string> = {
  NO_CREDENTIAL: "경력증명(SBT) 없음",
  CREDENTIAL_REVOKED: "경력증명이 철회됨",
  NOT_ENOUGH_MONTHS: "업종 인정 개월 수 부족",
  NOT_ENOUGH_SLOTIN: "업종 SlotIn 정산 완료 거래 횟수 부족",
  CONDITIONS_NOT_MET: "어느 조건도 충족하지 않음",
  CHAIN_UNAVAILABLE: "블록체인 조회 실패(검증 불가)",
  NO_WALLET: "지갑 미연결",
};
/** "유효 SBT + (경력 3개월 이상 또는 SlotIn 거래 2회 이상)" */
export function conditionText(c: Conditions): string {
  const parts = [c.externalMonthsMin > 0 ? `업종 경력증명 ${c.externalMonthsMin}개월 이상` : null, c.slotinCountMin > 0 ? `업종 SlotIn 정산 완료 거래 ${c.slotinCountMin}회 이상` : null].filter(Boolean);
  return parts.length === 0 ? "유효 경력증명(SBT)" : `유효 경력증명(SBT) + ${parts.join(c.combine === "OR" ? " 또는 " : " 그리고 ")}`;
}

export const fmtTime = (unix: string | number) => new Date(Number(unix) * 1000).toLocaleString();
