/**
 * Trade history panels (IMPLEMENTATION_PLAN B2, B3). Objective counts only — no fault judgement, trust score or
 * rating. The internal SlotIn career is kept apart from the external career credential (SBT) and never updates it.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { dateTime, slotAmount } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { COMPLETION, type EmployerHistory, employerHistory, hours, type PartyStats, short, type WorkerHistory, workerHistory } from "../lib/history.ts";

export function PartyStatsView({ stats }: { stats: PartyStats }) {
  const rows: [string, number][] = [
    ["채용 확정", stats.hired],
    ["정상 승인 지급", stats.paidNormal],
    ["무응답 후 지급", stats.paidTimeout],
    ["분쟁 후 근로자 지급", stats.disputePaid],
    ["분쟁 후 사업주 반환", stats.disputeRefunded],
    ["미해결 분쟁", stats.disputeOpen],
    ["상호 취소", stats.cancelledMutual],
    ["진행 중", stats.inProgress],
  ];
  return (
    <div className="stack small">
      <div className="info-grid">
        {rows.map(([k, v]) => (
          <div key={k}>
            <span className="label">{k}</span>
            <br />
            <b>{v}건</b>
          </div>
        ))}
      </div>
      <p className="muted">분쟁 발생 {stats.disputeRaised}건 (위 결과 항목과 겹칠 수 있는 별도 통계)</p>
    </div>
  );
}

/** A worker's internal SlotIn career and trade statistics (self: individual trades too). */
export function WorkerHistoryPanel({ userId, title = "SlotIn 근무 이력", lazy = false }: { userId: number; title?: string; lazy?: boolean }) {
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
    <div className="stack">
      <div className="row">
        <b>{title}</b>
        <button type="button" className="btn small" onClick={load}>
          {h === undefined ? "조회" : "새로고침"}
        </button>
      </div>
      {msg && <p className={`small ${msg.startsWith("실패") ? "fail" : "muted"}`}>{msg}</p>}
      {h && (
        <>
          <p>
            인정 거래 <b>{h.career.recognizedTotal}건</b> · 서로 다른 사업주 {h.career.distinctEmployers}명 · 누적 약정 근무 {hours(h.career.contractedSeconds)}
            {h.career.latestWorkEnd && ` · 최근 근무 ${dateTime(h.career.latestWorkEnd)}`}
          </p>
          {h.career.byCategory.length > 0 && (
            <p className="muted small">
              {h.career.byCategory.map((c) => `${CATEGORY[c.workCategoryCode - 1]} ${c.count}건`).join(" · ")}
            </p>
          )}
          {h.unverifiedCount > 0 && <p className="fail small">근무 조건 무결성을 확인하지 못한 지급 거래 {h.unverifiedCount}건은 반영하지 않았습니다.</p>}
          <div className="inset">
            <div className="row">
              <b>SlotIn 거래 요약</b>
              <span className="muted small">채용 확정 {h.stats.hired}건 · 분쟁 발생 {h.stats.disputeRaised}건</span>
            </div>
            <TradeBreakdown stats={h.stats} />
          </div>
          {h.detail && h.career.recent.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>최근 정산 거래</th>
                    <th>업종</th>
                    <th>근무</th>
                    <th>급여</th>
                  </tr>
                </thead>
                <tbody>
                  {h.career.recent.map((j) => (
                    <tr key={j.jobId}>
                      <td>
                        <Link to={`/trades/${j.jobId}`}>{j.title}</Link>
                        <br />
                        <span className="muted small">{j.workplaceName}</span>
                      </td>
                      <td>{CATEGORY[j.workCategoryCode - 1]}</td>
                      <td>{dateTime(j.workStart)}</td>
                      <td className="nowrap">{slotAmount(j.wage)} SLOT</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small">급여 전액이 지급된 거래만 인정하며, 외부 경력증명(SBT)과 별도입니다. 기준 블록 #{h.snapshot.blockNumber}</p>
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
    <div className="stack">
      <div className="row">
        <b>{title}</b>
        <button type="button" className="btn small" onClick={load}>
          {h === undefined ? "조회" : "새로고침"}
        </button>
      </div>
      {msg && <p className={`small ${msg.startsWith("실패") ? "fail" : "muted"}`}>{msg}</p>}
      {h && (
        <>
          <div className="inset">
            <div className="row">
              <b>SlotIn 거래 요약</b>
              <span className="muted small">채용 확정 {h.stats.hired}건 · 분쟁 발생 {h.stats.disputeRaised}건</span>
            </div>
            <TradeBreakdown stats={h.stats} />
          </div>
          <p className="muted small">
            등록한 일자리 {h.extra.created} · 채용 전 취소 {h.extra.cancelledBeforeHire} · 미채용 만료 {h.extra.expired} · 모집 중 {h.extra.recruiting} · 기준 블록 #{h.snapshot.blockNumber}
          </p>
          {h.unverifiedCount > 0 && <p className="fail small">근무 조건 무결성 확인 실패 공고 {h.unverifiedCount}건</p>}
          {h.detail && h.recent.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>공고</th>
                    <th>근무</th>
                    <th>상태</th>
                  </tr>
                </thead>
                <tbody>
                  {h.recent.map((j) => (
                    <tr key={j.jobId}>
                      <td>
                        <Link to={`/trades/${j.jobId}`}>{j.title}</Link>
                        {j.worker && <span className="muted small"> · 근로자 {short(j.worker)}</span>}
                        {!j.termsVerified && <span className="fail small"> · 무결성 실패</span>}
                      </td>
                      <td>{dateTime(j.workStart)}</td>
                      <td>{COMPLETION[j.state] ?? j.state}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** How every hired trade ended, as one stacked bar and a legend (counts only, same basis as PartyStats). */
export function TradeBreakdown({ stats }: { stats: PartyStats }) {
  const entries: [string, number, string][] = [
    ["정상 완료 지급", stats.paidNormal, "#3c805e"],
    ["무응답 후 지급", stats.paidTimeout, "#809bd5"],
    ["분쟁 해결 후 지급", stats.disputePaid, "#3046ce"],
    ["분쟁 해결 후 반환", stats.disputeRefunded, "#cf965c"],
    ["상호 취소", stats.cancelledMutual, "#aab2c0"],
    ...(stats.disputeOpen > 0 ? [["분쟁 중", stats.disputeOpen, "#e0913f"] as [string, number, string]] : []),
    ["진행 중", stats.inProgress, "#dfe2e7"],
  ];
  const paid = stats.paidNormal + stats.paidTimeout + stats.disputePaid;
  return (
    <div className="trade-breakdown">
      <div className="row">
        <span className="muted">정산 완료 거래</span>
        <strong className="summary-number">{paid}건</strong>
      </div>
      <div className="trade-bar" role="img" aria-label={entries.map(([k, v]) => `${k} ${v}건`).join(", ")}>
        {entries.filter(([, v]) => v > 0).map(([k, v, c]) => (
          <i key={k} style={{ flex: v, background: c }} />
        ))}
      </div>
      <div className="trade-legend">
        {entries.map(([k, v, c]) => (
          <div key={k} className="legend-line">
            <i style={{ background: c }} />
            <span>{k}</span>
            <b>{v}건</b>
          </div>
        ))}
      </div>
    </div>
  );
}

/** "SlotIn 거래 요약" card: the title, the total of hired trades and the breakdown. */
export function TradeSummaryView({ stats, className = "" }: { stats: PartyStats | null; className?: string }) {
  return (
    <div className={`card trade-summary ${className}`}>
      <div className="card-head">
        <h2>SlotIn 거래 요약</h2>
        {stats && <span className="muted small nowrap">전체 {stats.hired}건</span>}
      </div>
      {stats ? <TradeBreakdown stats={stats} /> : <p className="muted small">거래 기록을 불러오지 못했습니다.</p>}
    </div>
  );
}

/** Sidebar "SlotIn 거래 요약" for the employer dashboard, read from the chain (`/employers/:id/history`). */
export function TradeSummaryCard({ userId }: { userId: number }) {
  const [stats, setStats] = useState<PartyStats | null>(null);
  const [msg, setMsg] = useState("블록체인에서 조회 중…");
  useEffect(() => {
    employerHistory(userId).then(
      (r) => {
        setStats(r.history?.stats ?? null);
        setMsg(r.history === null ? "지갑이 연결되지 않아 거래 기록이 없습니다." : "");
      },
      (e: Error) => setMsg(`조회 실패: ${e.message}`),
    );
  }, [userId]);
  if (stats) return <TradeSummaryView stats={stats} className="sidebar-summary" />;
  return (
    <div className="card trade-summary sidebar-summary">
      <div className="card-head">
        <h2>SlotIn 거래 요약</h2>
      </div>
      <p className={`small ${msg.startsWith("조회 실패") ? "fail" : "muted"}`}>{msg}</p>
    </div>
  );
}
