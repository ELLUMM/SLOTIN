/**
 * Hiring-condition judgment (IMPLEMENTATION_PLAN C3): verdict, base eligibility (ACTIVE SBT) and each condition
 * with its aggregate value and requirement, and the block it was judged at. Never job ids or hashes.
 */
import { credentialMonthsText } from "../lib/career-status.ts";
import { dateTime } from "../lib/format.ts";
import { CATEGORY, type Conditions, QUAL_REASON, type Qualification } from "../lib/jobs.ts";
import { Tag } from "./ui.tsx";

const STATUS: Record<string, string> = { MET: "충족", NOT_MET: "미충족", UNKNOWN: "확인 불가", NOT_USED: "조건 없음" };

/** "카페 경력 3개월 이상 또는 거래 2건 이상" / "유효한 경력증명 보유" */
export function conditionShort(c: Conditions, categoryCode: number): string {
  const cat = CATEGORY[categoryCode - 1] ?? "";
  const parts = [c.externalMonthsMin > 0 ? `${cat} 경력 ${c.externalMonthsMin}개월 이상` : null, c.slotinCountMin > 0 ? `${cat} SlotIn 거래 ${c.slotinCountMin}건 이상` : null].filter(Boolean);
  return parts.length === 0 ? "유효한 경력증명 보유" : parts.join(c.combine === "OR" ? " 또는 " : " 그리고 ");
}

/** One line for job cards: "● 조건 충족 · 카페 경력 3개월 이상" / "⊗ 미충족 · 공고에서 요구한 경력" */
export function JudgeLine({ q, condition }: { q: Qualification | undefined; condition: string }) {
  if (q === undefined) return <p className="judge">{condition}</p>;
  if (q.verdict === "QUALIFIED")
    return (
      <p className="judge">
        <b className="okc">● 조건 충족</b> · {condition}
      </p>
    );
  if (q.verdict === "UNVERIFIABLE")
    return (
      <p className="judge">
        <b className="no">⊗ 확인 불가</b> · 블록체인 조회 실패, 잠시 후 다시 확인
      </p>
    );
  const missing = q.reason === "NO_CREDENTIAL" ? "경력증명 없음" : q.reason === "CREDENTIAL_REVOKED" ? "경력증명 철회됨" : q.reason === "NO_WALLET" ? "지갑 미연결" : `공고에서 요구한 경력 (${condition})`;
  return (
    <p className="judge">
      <b className="no">⊗ 미충족</b> · {missing}
    </p>
  );
}

export function qualTag(q: Qualification) {
  return q.verdict === "QUALIFIED" ? <Tag tone="ok">조건 충족</Tag> : q.verdict === "UNVERIFIABLE" ? <Tag tone="gray">확인 불가</Tag> : <Tag tone="warn">조건 미충족</Tag>;
}

/** Full judgment (job detail, applicants). */
export function QualificationView({ q }: { q: Qualification }) {
  return (
    <div className="stack small">
      <div className="left">
        {qualTag(q)}
        {q.verdict === "NOT_QUALIFIED" && <span className="muted">{QUAL_REASON[q.reason ?? ""] ?? q.reason}</span>}
      </div>
      <p className="muted">
        기본 자격(유효 경력증명) {STATUS[q.base.status]} · 경력증명 {credentialMonthsText(q)} / 필요 {q.external.required}개월 ({STATUS[q.external.status]}) · SlotIn 정산 완료 거래 {q.slotin.value ?? "?"}건 / 필요 {q.slotin.required} ({STATUS[q.slotin.status]})
        {q.slotin.unverifiedExcluded ? ` · 무결성 실패 ${q.slotin.unverifiedExcluded}건 제외` : ""} · {q.combine === "OR" ? "하나 이상 충족" : "모두 충족"}
        {q.basis && ` · 기준 블록 #${q.basis.blockNumber} (${dateTime(q.basis.timestamp)})`}
      </p>
    </div>
  );
}
