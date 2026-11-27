/**
 * Trade history panels (IMPLEMENTATION_PLAN B2, B3). Objective counts only — no fault judgement, trust score or
 * rating. The internal SlotIn career is kept apart from the external career credential (SBT) and never updates it.
 * Function first; the design is done in the UI/UX stage.
 */
import { formatUnits } from "ethers";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { CATEGORY, fmtTime } from "../lib/jobs.ts";
import { COMPLETION, type EmployerHistory, employerHistory, hours, type PartyStats, short, type WorkerHistory, workerHistory } from "../lib/history.ts";

export function PartyStatsView({ stats }: { stats: PartyStats }) {
  return (
    <p className="muted">
      채용 확정 {stats.hired} · 정상 승인 지급 {stats.paidNormal} · 무응답 후 지급 {stats.paidTimeout} · 분쟁 후 근로자 지급 {stats.disputePaid} · 분쟁 후 사업주 반환 {stats.disputeRefunded} · 미해결 분쟁 {stats.disputeOpen} · 상호 취소 {stats.cancelledMutual} · 진행 중 {stats.inProgress}
      <br />
      분쟁 발생 {stats.disputeRaised}건 (위 결과 항목과 겹칠 수 있는 별도 통계)
    </p>
  );
}

/** A worker's internal SlotIn career and trade statistics (self: individual trades too). */
export function WorkerHistoryPanel({ userId, title = "SlotIn 근무 이력 (내부 거래 경력)", lazy = false }: { userId: number; title?: string; lazy?: boolean }) {
  const [h, setH] = useState<WorkerHistory | null | undefined>(undefined);
  const [msg, setMsg] = useState("");
  const load = () => {
    setMsg("블록체인에서 조회 중…");
    workerHistory(userId).then(
      (r) => {
        setH(r.history);
        setMsg(r.history === null ? "지갑이 연결되지 않아 이력이 없습니다." : "");
      },
      (e: Error) => setMsg(`실패: ${e.message}`),
    );
  };
  useEffect(() => {
    setH(undefined);
    if (!lazy) load();
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div>
      <strong>{title}</strong> {(lazy || h !== undefined) && <button onClick={load}>{h === undefined ? "조회" : "새로고침"}</button>}
      {msg && <span className={msg.startsWith("실패") ? "fail" : "muted"}> {msg}</span>}
      {h && (
        <>
          <p className="muted">
            급여 전액 지급이 완료된 SlotIn 거래(정상 지급·무응답 후 지급·분쟁 후 지급)만 인정합니다. 외부 경력증명(SBT)과 별도이며 SBT를 바꾸지 않습니다. 기준 블록 #{h.snapshot.blockNumber} ({fmtTime(h.snapshot.timestamp)})
          </p>
          <p>
            인정 경력 <strong>{h.career.recognizedTotal}건</strong> · 서로 다른 사업주 {h.career.distinctEmployers}명 · 누적 약정 근무 시간(휴게 포함, 실제 근로시간 아님) {hours(h.career.contractedSeconds)}
            {h.career.latestWorkEnd && ` · 최근 약정 근무일 ${fmtTime(h.career.latestWorkEnd)}`}
          </p>
          {h.career.awaitingWorkEnd > 0 && <p className="muted">약정 종료 전에 지급된 거래 {h.career.awaitingWorkEnd}건은 약정 종료 시각이 지난 뒤 근무 시간·최근 근무일에 반영됩니다.</p>}
          <ul>
            {h.career.byCategory.map((c) => (
              <li key={c.workCategoryCode}>
                {CATEGORY[c.workCategoryCode - 1]}: {c.count}건 · 약정 {hours(c.contractedSeconds)}
                {c.latestWorkEnd && ` · 최근 ${fmtTime(c.latestWorkEnd)}`}
              </li>
            ))}
          </ul>
          {h.unverifiedCount > 0 && <p className="fail">근무 조건 무결성을 확인하지 못한 지급 거래 {h.unverifiedCount}건은 경력에 반영하지 않았습니다.</p>}
          {h.career.unverified.length > 0 && (
            <ul>
              {h.career.unverified.map((u) => (
                <li key={u.jobId} className="fail">
                  Job #{u.jobId} ({COMPLETION[u.completionType] ?? u.completionType}) · 불일치: {u.problems.join(", ")}
                </li>
              ))}
            </ul>
          )}
          <PartyStatsView stats={h.stats} />
          {h.detail && h.career.recent.length > 0 && (
            <>
              <div>최근 인정 거래</div>
              <ul>
                {h.career.recent.map((j) => (
                  <li key={j.jobId}>
                    <Link to={`/trades/${j.jobId}`}>Job #{j.jobId}</Link> {j.title} · {j.workplaceName} · {CATEGORY[j.workCategoryCode - 1]} · {fmtTime(j.workStart)} ~ {fmtTime(j.workEnd)} · {formatUnits(BigInt(j.wage), 18)} SLOT · {COMPLETION[j.completionType]}
                  </li>
                ))}
              </ul>
            </>
          )}
          {!h.detail && <p className="muted">다른 사용자에게는 집계만 표시합니다(개별 거래는 당사자만).</p>}
        </>
      )}
    </div>
  );
}

/** An employer's trade statistics (self: own recent jobs with links). */
export function EmployerHistoryPanel({ userId, title = "사업주 거래 이력", lazy = true }: { userId: number; title?: string; lazy?: boolean }) {
  const [h, setH] = useState<EmployerHistory | null | undefined>(undefined);
  const [msg, setMsg] = useState("");
  const load = () => {
    setMsg("블록체인에서 조회 중…");
    employerHistory(userId).then(
      (r) => {
        setH(r.history);
        setMsg(r.history === null ? "지갑이 연결되지 않아 이력이 없습니다." : "");
      },
      (e: Error) => setMsg(`실패: ${e.message}`),
    );
  };
  useEffect(() => {
    setH(undefined);
    if (!lazy) load();
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div>
      <strong>{title}</strong> <button onClick={load}>{h === undefined ? "조회" : "새로고침"}</button>
      {msg && <span className={msg.startsWith("실패") ? "fail" : "muted"}> {msg}</span>}
      {h && (
        <>
          <PartyStatsView stats={h.stats} />
          <p className="muted">
            등록한 일자리 {h.extra.created} · 채용 전 취소 {h.extra.cancelledBeforeHire} · 미채용 만료 {h.extra.expired} · 모집 중 {h.extra.recruiting} (채용 전 거래는 확정 거래 집계에서 제외) · 기준 블록 #{h.snapshot.blockNumber}
          </p>
          {h.unverifiedCount > 0 && <p className="fail">근무 조건 무결성 확인 실패 공고 {h.unverifiedCount}건</p>}
          {h.detail && (
            <ul>
              {h.recent.map((j) => (
                <li key={j.jobId}>
                  <Link to={`/trades/${j.jobId}`}>Job #{j.jobId}</Link> {j.title} · {CATEGORY[j.workCategoryCode - 1]} · {fmtTime(j.workStart)} · {COMPLETION[j.state] ?? j.state}
                  {j.worker && ` · 근로자 ${short(j.worker)}`}
                  {!j.termsVerified && <span className="fail"> · 무결성 실패</span>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
