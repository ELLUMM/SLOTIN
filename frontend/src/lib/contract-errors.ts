/**
 * Contract errors in words a user understands. Custom errors of CareerSBT, JobEscrow and the OpenZeppelin
 * bases are decoded from the revert data (human-readable fragments, no deployment ABI needed).
 */
import { Interface } from "ethers";

const MESSAGES: Record<string, string> = {
  // access
  OwnableUnauthorizedAccount: "이 작업은 CareerSBT 관리자 지갑만 할 수 있습니다. MetaMask에서 관리자 지갑으로 전환하세요.",
  NotAdmin: "JobEscrow 관리자 지갑만 할 수 있는 작업입니다.",
  RoleUnchanged: "이미 같은 권한 상태입니다(변경할 필요가 없음).",
  NotEmployer: "이 지갑에는 온체인 사업주 권한이 없습니다. 사업장 승인과 권한 부여를 확인하세요.",
  NotJobEmployer: "이 공고를 만든 사업주 지갑만 할 수 있습니다.",
  NotJobWorker: "이 일자리에 채용된 근로자 지갑만 할 수 있습니다.",
  NotOfferedWorker: "채용 제안을 받은 근로자 지갑만 수락하거나 거절할 수 있습니다.",
  NotJobParty: "이 일자리의 사업주나 근로자만 할 수 있습니다.",
  // CareerSBT
  InvalidConsentSignature: "근로자 동의 서명이 맞지 않습니다. 근로자가 다시 동의해야 합니다.",
  ConsentExpired: "근로자 동의 기한이 지났습니다. 발급을 다시 준비하세요.",
  StaleVersion: "경력증명 버전이 바뀌었습니다(다른 갱신·철회가 먼저 처리됨). 화면을 새로고침한 뒤 다시 준비하세요.",
  AlreadyIssued: "이 지갑에는 이미 경력증명이 있습니다. 갱신으로 처리하세요.",
  NotActive: "유효(ACTIVE) 상태의 경력증명만 철회할 수 있습니다.",
  NonexistentCredential: "존재하지 않는 경력증명입니다.",
  SameCredential: "현재와 같은 내용으로는 갱신할 수 없습니다.",
  InvalidContent: "경력증명 내용(해시·CID·개월 수)이 올바르지 않습니다.",
  SoulboundTransferBlocked: "경력증명은 양도할 수 없습니다.",
  ApprovalDisabled: "경력증명은 양도 승인을 할 수 없습니다.",
  // JobEscrow
  InvalidWage: "급여는 0보다 커야 합니다.",
  InvalidSchedule: "근무 시작은 현재 이후, 종료는 시작 이후여야 합니다.",
  InvalidWorkCategory: "근무 분야 코드가 올바르지 않습니다.",
  InvalidTermsHash: "근무 조건 해시가 비어 있습니다.",
  DepositMismatch: "예치 금액이 맞지 않습니다.",
  InvalidStatus: "현재 일자리 상태에서는 할 수 없는 작업입니다. 화면을 새로고침하세요.",
  WorkAlreadyStarted: "근무 시작 시각이 지나 할 수 없습니다.",
  WorkNotStarted: "아직 근무가 시작되지 않았습니다.",
  WorkNotEnded: "아직 근무가 끝나지 않았습니다.",
  InvalidWorker: "채용할 근로자 주소가 올바르지 않습니다.",
  OfferNonceMismatch: "채용 제안이 바뀌었습니다. 화면을 새로고침한 뒤 최신 제안에 응답하세요.",
  TermsHashMismatch: "근무 조건이 공고 원문과 다릅니다. 수락할 수 없습니다.",
  JobNotFound: "존재하지 않는 일자리입니다.",
  DeadlinePassed: "기한이 지났습니다.",
  DeadlineNotReached: "아직 기한이 되지 않았습니다.",
  // tokens
  ERC20InsufficientAllowance: "토큰 사용 승인(approve) 금액이 부족합니다.",
  ERC20InsufficientBalance: "토큰 잔액이 부족합니다.",
};

/** What to do after a time-boundary refusal (the relay simulation or the chain judged block.timestamp). */
const TIME_HINT: Record<string, string> = {
  WorkNotStarted: "체인 시각으로는 아직 근무 시작 전입니다. 새 블록(Sepolia 약 12초)이 생긴 뒤 다시 시도하세요.",
  WorkAlreadyStarted: "체인 시각으로 근무 시작 시각이 지나 이 작업은 할 수 없습니다. 채용 확정 전 공고는 '미채용 만료 처리'로 예치금을 돌려받을 수 있습니다.",
  WorkNotEnded: "체인 시각으로는 아직 근무 종료 전입니다. 종료 후 다시 시도하세요.",
  DeadlineNotReached: "체인 시각으로는 아직 지급 기한 전입니다. 기한 후 다시 시도하세요.",
  DeadlinePassed: "체인 시각으로 지급 기한이 지났습니다. 근로자는 '무응답 급여 청구'로 받을 수 있습니다.",
};

/** Guidance for a refusal whose text names a time-boundary error of JobEscrow; null otherwise. */
export function timeBoundaryHint(reason: string): string | null {
  const name = Object.keys(TIME_HINT).find((k) => new RegExp(`\\b${k}\\b`).test(reason));
  return name === undefined ? null : `${MESSAGES[name] ?? ""} ${TIME_HINT[name]}`.trim();
}

const iface = new Interface([
  "error OwnableUnauthorizedAccount(address account)",
  "error NotAdmin()",
  "error RoleUnchanged(address account)",
  "error NotEmployer(address account)",
  "error NotJobEmployer(uint256 jobId)",
  "error NotJobWorker(uint256 jobId)",
  "error NotOfferedWorker(uint256 jobId)",
  "error NotJobParty(uint256 jobId)",
  "error InvalidConsentSignature()",
  "error ConsentExpired(uint256 deadline)",
  "error StaleVersion(uint32 expected, uint32 current)",
  "error AlreadyIssued(address owner, uint256 tokenId)",
  "error NotActive(uint256 tokenId)",
  "error NonexistentCredential(uint256 tokenId)",
  "error SameCredential()",
  "error InvalidContent()",
  "error SoulboundTransferBlocked()",
  "error ApprovalDisabled()",
  "error InvalidWage()",
  "error InvalidSchedule()",
  "error InvalidWorkCategory(uint16 code)",
  "error InvalidTermsHash()",
  "error DepositMismatch(uint256 expected, uint256 received)",
  "error InvalidStatus(uint256 jobId, uint8 current)",
  "error WorkAlreadyStarted(uint256 jobId)",
  "error WorkNotStarted(uint256 jobId)",
  "error WorkNotEnded(uint256 jobId)",
  "error InvalidWorker()",
  "error OfferNonceMismatch(uint256 jobId, uint32 current, uint32 provided)",
  "error TermsHashMismatch(uint256 jobId, bytes32 current, bytes32 provided)",
  "error JobNotFound(uint256 jobId)",
  "error DeadlinePassed(uint256 jobId)",
  "error DeadlineNotReached(uint256 jobId)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
]);

/** Finds revert data in an ethers / MetaMask error. */
function revertData(e: unknown): string | null {
  const seen = new Set<unknown>();
  const walk = (x: unknown): string | null => {
    if (x === null || typeof x !== "object" || seen.has(x)) return null;
    seen.add(x);
    const o = x as Record<string, unknown>;
    if (typeof o.data === "string" && /^0x[0-9a-fA-F]{8}/.test(o.data)) return o.data;
    for (const k of ["error", "info", "data", "cause"]) {
      const r = walk(o[k]);
      if (r) return r;
    }
    return null;
  };
  return walk(e);
}

/** User-facing message of a contract error, or null when it is not a known contract error. */
export function contractErrorMessage(e: unknown): string | null {
  const data = revertData(e);
  if (data === null) return null;
  try {
    const parsed = iface.parseError(data);
    if (parsed === null) return null;
    return `${MESSAGES[parsed.name] ?? "컨트랙트가 요청을 거부했습니다."} (${parsed.name})`;
  } catch {
    return null;
  }
}
