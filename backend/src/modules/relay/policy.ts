/**
 * Allow-list of gas-sponsored calls (DECISIONS.md §9-9, §16 F). A request is sponsored only if its target is
 * one of the deployment records' contracts below and its function is listed here; every admin function
 * (JobEscrow grantEmployer / revokeEmployer / transferAdmin / acceptAdmin, CareerSBT issue / update / revoke /
 * ownership) and every unlisted function (e.g. MockToken transfer / transferFrom) is refused. The contracts
 * still enforce their own rules (direct-only admin functions, parties, nonces); this list is the service's
 * operating policy on top of them.
 *
 * gasCap: the most a signed request may forward to the call (ForwardRequest.gas). Set from the measured
 * direct-call gas (docs/GAS_REPORT.md: faucet ≤ 51k, approve ≤ 47k, createJob ≤ 172k, hire / accept ≤ 38k,
 * payouts ≤ 81k, revokeByHolder 39k, all including the 21k base) with a wide margin.
 * kind: "general" counts towards the per-user daily limit; "faucet" has its own limit; "payout" calls that
 * end a job and move the deposit (pay, refund) are not limited per user so nobody's funds get stuck behind
 * the counter (they still count towards the platform's daily spend cap).
 */
import { Interface, type Result } from "ethers";

export type RelayTarget = "JobEscrow" | "MockToken" | "CareerSBT";
export type RelayKind = "general" | "faucet" | "payout";
export type RelayRole = "EMPLOYER" | "WORKER" | "ANY";

/**
 * Accounts that may be gas-sponsored at all (DECISIONS.md §16, 2026-11-28): workers and employers. "ANY" in a
 * rule means either of them, never ADMIN — admin transactions are sent directly from the admin's own wallet,
 * and the admin gets no sponsored faucet either.
 */
export const SPONSORED_ROLES: readonly string[] = ["WORKER", "EMPLOYER"];
export const isSponsoredRole = (role: string) => SPONSORED_ROLES.includes(role);

export interface RelayRule {
  target: RelayTarget;
  fn: string;
  gasCap: bigint;
  kind: RelayKind;
  /** service role allowed to request it (the contract checks the party itself) */
  role: RelayRole;
  label: string;
}

const rule = (target: RelayTarget, fn: string, gasCap: number, kind: RelayKind, role: RelayRole, label: string): RelayRule => ({ target, fn, gasCap: BigInt(gasCap), kind, role, label });

export const RELAY_RULES: RelayRule[] = [
  rule("MockToken", "faucet", 120_000, "faucet", "ANY", "테스트 토큰 받기"),
  rule("MockToken", "approve", 120_000, "general", "EMPLOYER", "급여 예치 승인 (JobEscrow)"),
  rule("JobEscrow", "createJob", 300_000, "general", "EMPLOYER", "급여 예치·일자리 생성"),
  rule("JobEscrow", "hireWorker", 120_000, "general", "EMPLOYER", "채용 제안"),
  rule("JobEscrow", "withdrawOffer", 120_000, "general", "EMPLOYER", "채용 제안 철회"),
  rule("JobEscrow", "acceptHire", 120_000, "general", "WORKER", "채용 제안 수락"),
  rule("JobEscrow", "rejectOffer", 120_000, "general", "WORKER", "채용 제안 거절"),
  rule("JobEscrow", "requestCancellation", 120_000, "general", "ANY", "상호 취소 요청"),
  rule("JobEscrow", "rejectCancellation", 120_000, "general", "ANY", "상호 취소 거절"),
  rule("JobEscrow", "raiseDispute", 120_000, "general", "ANY", "이의 제기"),
  rule("JobEscrow", "proposeSettlement", 150_000, "general", "ANY", "정산안 제안"),
  rule("JobEscrow", "rejectSettlement", 120_000, "general", "ANY", "정산안 거절"),
  rule("JobEscrow", "withdrawSettlement", 120_000, "general", "ANY", "정산안 철회"),
  rule("JobEscrow", "cancelJob", 200_000, "payout", "EMPLOYER", "채용 전 공고 취소 (예치금 반환)"),
  rule("JobEscrow", "expireJob", 200_000, "payout", "ANY", "미채용 만료 처리 (예치금 반환)"),
  rule("JobEscrow", "agreeCancellation", 200_000, "payout", "ANY", "상호 취소 동의 (예치금 반환)"),
  rule("JobEscrow", "approveCompletion", 200_000, "payout", "EMPLOYER", "근무 완료 승인·급여 지급"),
  rule("JobEscrow", "claimPayment", 200_000, "payout", "WORKER", "무응답 급여 청구"),
  rule("JobEscrow", "agreeSettlement", 200_000, "payout", "ANY", "정산안 동의"),
  rule("CareerSBT", "revokeByHolder", 120_000, "general", "WORKER", "경력증명 직접 철회"),
];

/**
 * failureReason of an UNKNOWN request whose signed forwarder nonce was used although no transaction of SlotIn is
 * known for it (a send error after broadcasting): the outcome cannot be attributed. It stays UNKNOWN (the
 * schema requires a tx hash for FAILED), does not block the user's next requests (nothing of it is still
 * pending) and is never re-sent; a deposit draft with such a request is not deposited again.
 */
export const OUTCOME_UNATTRIBUTED = "outcome unknown: the forwarder nonce was used";
export const isUnattributed = (r: { status: string; failureReason: string | null }) => r.status === "UNKNOWN" && r.failureReason?.startsWith(OUTCOME_UNATTRIBUTED) === true;

export const ruleOf = (target: RelayTarget, fn: string) => RELAY_RULES.find((r) => r.target === target && r.fn === fn);

export interface RelayContracts {
  JobEscrow: { address: string; abi: unknown[] };
  MockToken: { address: string; abi: unknown[] };
  CareerSBT: { address: string; abi: unknown[] };
}

export interface DecodedCall {
  target: RelayTarget;
  fn: string;
  args: Result;
  rule: RelayRule;
}

/** Decodes `data` for `to`; null when the target or the function is not on the allow-list. */
export function decodeAllowed(contracts: RelayContracts, to: string, data: string): DecodedCall | null {
  const target = (Object.keys(contracts) as RelayTarget[]).find((k) => contracts[k].address.toLowerCase() === to.toLowerCase());
  if (target === undefined) return null;
  let parsed;
  try {
    parsed = new Interface(contracts[target].abi as never).parseTransaction({ data });
  } catch {
    return null;
  }
  if (parsed === null) return null;
  const r = ruleOf(target, parsed.name);
  if (r === undefined) return null;
  // the exact ABI encoding only (no trailing bytes: the forwarder appends the signer itself)
  const canonical = new Interface(contracts[target].abi as never).encodeFunctionData(parsed.fragment, parsed.args);
  if (canonical.toLowerCase() !== data.toLowerCase()) return null;
  return { target, fn: parsed.name, args: parsed.args, rule: r };
}

/** Custom error name of a revert from one of the contracts (simulation diagnosis). */
export function decodeRevert(contracts: RelayContracts, to: string, data: string): string | null {
  for (const k of Object.keys(contracts) as RelayTarget[]) {
    if (contracts[k].address.toLowerCase() !== to.toLowerCase()) continue;
    try {
      const e = new Interface(contracts[k].abi as never).parseError(data);
      if (e !== null) return e.name;
    } catch {
      /* not a custom error of this contract */
    }
  }
  return null;
}
