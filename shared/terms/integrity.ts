/**
 * Double integrity check of posted work terms (DECISIONS.md §9-4), shared by the backend (activation,
 * applying, hiring checks) and the worker's acceptance screen: (1) keccak256 of the canonical terms text =
 * the on-chain termsHash, and (2) the values inside the terms = the on-chain values (chain id, escrow,
 * employer, wage, work start / end, work category).
 */
import { parseCanonicalTerms, type TermsDocument } from "./terms.js";

export interface OnchainTerms {
  employer: string;
  wage: bigint;
  workStart: bigint;
  workEnd: bigint;
  workCategoryCode: number;
  termsHash: string;
}

export const INTEGRITY_FIELD_LABEL: Record<string, string> = {
  termsHash: "근무 조건 해시",
  chainId: "체인 ID",
  escrow: "에스크로 컨트랙트",
  employer: "사업주 지갑",
  wage: "급여",
  workStart: "근무 시작",
  workEnd: "근무 종료",
  workCategoryCode: "근무 분야",
};

/** Problems (field names) of terms `json` against the on-chain job; [] = both checks pass. */
export function termsIntegrityProblems(json: string, job: OnchainTerms, chain: { chainId: number; escrow: string }, keccak256: (d: Uint8Array) => string, doc: TermsDocument = parseCanonicalTerms(json)): string[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const p: string[] = [];
  if (!same(keccak256(new TextEncoder().encode(json)), job.termsHash)) p.push("termsHash");
  if (doc.chainId !== String(chain.chainId)) p.push("chainId");
  if (!same(doc.escrow, chain.escrow)) p.push("escrow");
  if (!same(doc.employer, job.employer)) p.push("employer");
  if (doc.wage !== job.wage.toString()) p.push("wage");
  if (doc.workStart !== job.workStart.toString()) p.push("workStart");
  if (doc.workEnd !== job.workEnd.toString()) p.push("workEnd");
  if (doc.workCategoryCode !== String(job.workCategoryCode)) p.push("workCategoryCode");
  return p;
}
