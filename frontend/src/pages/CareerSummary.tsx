/**
 * Integrated career view for the worker (IMPLEMENTATION_PLAN C2): the external certified career (CareerSBT) and the
 * internal SlotIn trade career read at one block, shown side by side but kept apart — trades never update the SBT.
 * The recent-work dates are display only (never a hiring condition). Function first; design in the UI/UX stage.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { hours, type PartyStats, type WorkerHistory } from "../lib/history.ts";
import { CATEGORY, fmtTime } from "../lib/jobs.ts";
import { PartyStatsView } from "../components/History.tsx";

interface Summary {
  basis: { blockNumber: number; timestamp: string };
  wallet: string;
  external: { state: "UNAVAILABLE" | "NONE" } | { state: "ACTIVE" | "REVOKED"; tokenId: string; version: number; months: number[] };
  internal: WorkerHistory["career"];
  stats: PartyStats;
}

export function CareerSummary() {
  const { user } = useSession();
  const [s, setS] = useState<Summary | null>(null);
  const [msg, setMsg] = useState("");
  const load = () => {
    setMsg("블록체인에서 조회 중…");
    api<{ summary: Summary | null }>("GET", "/career/summary").then(
      (r) => {
        setS(r.summary);
        setMsg(r.summary === null ? "지갑을 연결하면 경력을 볼 수 있습니다." : "");
      },
      (e: Error) => setMsg(`실패: ${e.message}`),
    );
  };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "WORKER") return <section>근로자 계정으로 로그인하세요.</section>;
  const ext = s?.external;
  return (
    <section>
      <h2>통합 경력</h2>
      <button onClick={load}>새로고침</button> {msg && <span className={msg.startsWith("실패") ? "fail" : "muted"}>{msg}</span>}
      {s && (
        <>
          <p className="muted">
            기준 블록 #{s.basis.blockNumber} ({fmtTime(s.basis.timestamp)}) · 외부 인증 경력(SBT)과 SlotIn 내부 거래 경력은 따로 관리되며, SlotIn 거래는 SBT를 바꾸지 않습니다.
          </p>
          <h3>① 외부 인증 경력 — 경력증명(SBT)</h3>
          {ext?.state === "UNAVAILABLE" && <p className="fail">조회 실패(없음으로 처리하지 않음). 잠시 후 새로고침하세요.</p>}
          {ext?.state === "NONE" && <p className="muted">경력증명이 없습니다. <Link to="/career">경력 신청·동의</Link></p>}
          {ext && "tokenId" in ext && (
            <p className={ext.state === "ACTIVE" ? "ok" : "fail"}>
              {ext.state === "ACTIVE" ? "유효" : "철회됨 — 모든 공고에 지원할 수 없습니다(SlotIn 거래 경력이 있어도)"} · 토큰 #{ext.tokenId} · 버전 {ext.version} · <Link to="/my-career">My Career Wallet</Link>
            </p>
          )}
          <h3>② SlotIn 내부 거래 경력</h3>
          <p>
            정산 완료 거래 <strong>{s.internal.recognizedTotal}회</strong> · 서로 다른 사업주 {s.internal.distinctEmployers}명 · 누적 약정 근무 시간(휴게 포함, 실제 근로시간 아님) {hours(s.internal.contractedSeconds)}
          </p>
          <p className="muted">
            정상 지급·무응답 후 지급·분쟁 후 지급(근무 종료 전 정산 포함)으로 급여 전액이 지급된 거래의 횟수입니다. 실제 근무 완료를 증명하지 않습니다.
            {s.internal.awaitingWorkEnd > 0 && ` 근무 종료 전 정산 ${s.internal.awaitingWorkEnd}건은 약정 시간·최근 근무일에 아직 반영되지 않았습니다.`}
          </p>
          {s.internal.unverified.length > 0 && <p className="fail">근무 조건 무결성 확인 실패로 제외된 지급 거래 {s.internal.unverified.length}건</p>}
          <PartyStatsView stats={s.stats} />
          <h3>업종별 비교</h3>
          <table>
            <thead>
              <tr>
                <th>업종</th>
                <th>① 경력증명 인정 개월</th>
                <th>② SlotIn 정산 완료 거래</th>
                <th>② 약정 근무 시간</th>
                <th>최근 약정 근무일(표시만)</th>
              </tr>
            </thead>
            <tbody>
              {CATEGORY.map((name, i) => {
                const c = s.internal.byCategory.find((x) => x.workCategoryCode === i + 1);
                return (
                  <tr key={name}>
                    <td>{name}</td>
                    <td>{ext && "months" in ext ? `${ext.months[i]}개월${ext.state === "REVOKED" ? " (철회)" : ""}` : "-"}</td>
                    <td>{c?.count ?? 0}회</td>
                    <td>{c ? hours(c.contractedSeconds) : "-"}</td>
                    <td>{c?.latestWorkEnd ? fmtTime(c.latestWorkEnd) : "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted">공고 지원 조건은 유효 SBT를 기본으로, ①과 ②를 공고가 정한 AND/OR로 판단합니다. 최근 근무일은 참고용이며 조건으로 쓰지 않습니다.</p>
        </>
      )}
    </section>
  );
}
