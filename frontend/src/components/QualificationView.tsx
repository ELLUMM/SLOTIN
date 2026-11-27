/**
 * One hiring-condition judgment (IMPLEMENTATION_PLAN C3): verdict, base eligibility (ACTIVE SBT) and each condition
 * with its aggregate value, requirement and status, and the block it was judged at. Never job ids or hashes.
 */
import { fmtTime, QUAL_REASON, type Qualification } from "../lib/jobs.ts";

const STATUS: Record<string, string> = { MET: "충족", NOT_MET: "미충족", UNKNOWN: "확인 불가", NOT_USED: "조건 없음" };

export function QualificationView({ q }: { q: Qualification }) {
  const verdict = q.verdict === "QUALIFIED" ? <span className="ok">자격 충족</span> : q.verdict === "NOT_QUALIFIED" ? <span className="fail">자격 미충족 — {QUAL_REASON[q.reason ?? ""] ?? q.reason}</span> : <span className="fail">검증 불가 — 블록체인 조회 실패(진행 불가, 잠시 후 다시 확인)</span>;
  return (
    <span>
      {verdict}
      <span className="muted">
        {" "}
        · 기본 자격(유효 SBT) {STATUS[q.base.status]} · 경력증명 {q.external.value ?? "?"}개월/필요 {q.external.required} {STATUS[q.external.status]} · SlotIn 정산 완료 거래 {q.slotin.value ?? "?"}회/필요 {q.slotin.required} {STATUS[q.slotin.status]}
        {q.slotin.unverifiedExcluded ? ` (무결성 실패 ${q.slotin.unverifiedExcluded}건 제외)` : ""} · {q.combine === "OR" ? "또는" : "그리고"}
        {q.basis && ` · 기준 블록 #${q.basis.blockNumber} (${fmtTime(q.basis.timestamp)})`}
      </span>
    </span>
  );
}
