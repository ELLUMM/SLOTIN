/**
 * One trade's on-chain history for its parties (IMPLEMENTATION_PLAN B1, B4, B5): every JobEscrow event with the
 * acting account recorded by the contract, the requester (signer) and the submitter (relayer when sponsored)
 * shown apart, linked offer / cancellation / settlement records, the terms integrity and the certificate PDF.
 * Read at one fixed block by the backend. Function first; the design is done in the UI/UX stage.
 */
import { formatUnits } from "ethers";
import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { CATEGORY, fmtTime, JOB_STATUS } from "../lib/jobs.ts";
import { COMPLETION, downloadCertificate, EVENT_LABEL, jobTimeline, ROUTE, short, type Timeline } from "../lib/history.ts";

const slot = (wei: string | null | undefined) => (wei == null ? "-" : `${formatUnits(BigInt(wei), 18)} SLOT`);

export function TradeDetail() {
  const { jobId = "" } = useParams();
  const [t, setT] = useState<Timeline | null>(null);
  const [msg, setMsg] = useState("");
  const load = () => {
    setMsg("블록체인에서 조회 중…");
    jobTimeline(jobId).then(
      (r) => {
        setT(r.timeline);
        setMsg("");
      },
      (e: Error) => setMsg(`실패: ${e.message}`),
    );
  };
  useEffect(load, [jobId]); // eslint-disable-line react-hooks/exhaustive-deps
  const txLink = (h: string) => (t?.explorerTx ? <a href={`${t.explorerTx}${h}`} target="_blank" rel="noreferrer">{short(h)}</a> : <span title={h}>{short(h)}</span>);
  const certificate = () => {
    setMsg("확인서 생성 중…");
    downloadCertificate(jobId).then(() => setMsg("확인서를 내려받았습니다(서비스에 저장하지 않음)."), (e: Error) => setMsg(`실패: ${e.message}`));
  };

  return (
    <section>
      <h2>거래 상세 — Job #{jobId}</h2>
      <button onClick={load}>새로고침</button> <button onClick={certificate} disabled={t === null}>근무 거래 확인서 PDF</button>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "muted"}>{msg}</p>}
      {t && (
        <>
          <p className="muted">
            기준 블록 #{t.snapshot.blockNumber} ({fmtTime(t.snapshot.timestamp)}) · {t.network} (chainId {t.chainId}) · JobEscrow {t.contracts.JobEscrow}
          </p>
          <p>
            {t.posting.title} · {t.posting.workplaceName} · {CATEGORY[t.job.workCategoryCode - 1]} · {slot(t.job.wage)} · 약정 {fmtTime(t.job.workStart)} ~ {fmtTime(t.job.workEnd)}
          </p>
          <p>
            상태: <strong>{JOB_STATUS[t.job.status] ?? t.job.status}</strong>
            {t.final && ` · ${COMPLETION[t.final.completionType] ?? t.final.completionType} · ${short(t.final.recipient)}에게 ${slot(t.final.amount)} · 행위자 ${short(t.final.actor)}`}
          </p>
          <p>
            사업주 {t.job.employer} · 근로자(채용 확정) {t.hiredWorker ?? "없음"}
          </p>
          <p className={t.terms.integrity.ok ? "ok" : "fail"}>
            근무 조건 무결성: {t.terms.integrity.ok ? "DB 원문 해시와 온체인 값이 모두 일치" : `불일치 (${t.terms.integrity.problems.join(", ")})`}
            {t.terms.accepted && ` · 수락 시 해시 ${t.terms.accepted.matchesOnchain ? "일치" : "불일치"} (제안 ${t.terms.accepted.offerNonce})`}
          </p>
          <p className="muted">
            예치: {t.deposit?.matchesWage ? `${slot(t.deposit.amount)} (${short(t.deposit.from)} → JobEscrow)` : "확인 못 함"}
            {t.payout && ` · 지급·반환 이체: ${t.payout.matchesAmount ? `${slot(t.payout.amount)} → ${short(t.payout.to)}` : "확인 못 함"}`}
          </p>

          <h3>채용 제안</h3>
          <ul>
            {t.offers.map((o) => (
              <li key={o.nonce}>
                제안 {o.nonce} → {short(o.worker)} · {{ PENDING: "응답 대기", WITHDRAWN: "철회", REJECTED: "거절", HIRED: "수락(채용 확정)", CLOSED: "거래 종료로 마감" }[o.outcome] ?? o.outcome}
              </li>
            ))}
            {t.offers.length === 0 && <li className="muted">없음</li>}
          </ul>
          {t.cancellations.length > 0 && (
            <>
              <h3>상호 취소 요청</h3>
              <ul>
                {t.cancellations.map((c) => (
                  <li key={c.nonce}>
                    요청 {c.nonce} · 요청자 {short(c.requester)} · {{ PENDING: "응답 대기", REJECTED: "거절", AGREED: "동의", UNANSWERED: "응답 없이 무효·종료" }[c.outcome] ?? c.outcome}
                  </li>
                ))}
              </ul>
            </>
          )}
          {t.dispute && <p>이의 제기: {short(t.dispute.actor)} · {t.dispute.timestamp && fmtTime(t.dispute.timestamp)}</p>}
          {t.settlements.length > 0 && (
            <>
              <h3>정산안</h3>
              <ul>
                {t.settlements.map((s) => (
                  <li key={s.nonce}>
                    정산안 {s.nonce} · 제안자 {short(s.proposer)} · {s.outcome === "PAY_WORKER" ? "근로자 전액 지급" : "사업주 전액 반환"} · {{ PENDING: "응답 대기", REJECTED: "거절", WITHDRAWN: "철회", AGREED: "동의" }[s.result] ?? s.result}
                    {s.closedBy && ` (${s.result === "AGREED" ? "동의자" : "행위자"} ${short(s.closedBy.actor)})`}
                  </li>
                ))}
              </ul>
            </>
          )}

          <h3>전체 이벤트</h3>
          <p className="muted">행위자 = 컨트랙트가 기록한 계정 · 요청자 = 직접 호출자 또는 대납 요청 서명자 · 제출자 = 트랜잭션을 보낸 계정(대납 시 SlotIn relayer)</p>
          <table>
            <thead>
              <tr>
                <th>시각</th>
                <th>이벤트</th>
                <th>행위자</th>
                <th>요청자</th>
                <th>제출자·경로</th>
                <th>트랜잭션</th>
              </tr>
            </thead>
            <tbody>
              {t.events.map((e) => (
                <tr key={`${e.txHash}-${e.logIndex}`}>
                  <td>{fmtTime(e.timestamp)}</td>
                  <td>{EVENT_LABEL[e.name] ?? e.name}</td>
                  <td title={e.actor}>{short(e.actor)}</td>
                  <td title={e.evidence.signedCall ?? ""}>{e.evidence.requester ? short(e.evidence.requester) : <span className="fail">확인 불가 ({e.evidence.reason})</span>}</td>
                  <td title={e.evidence.submitter}>
                    {short(e.evidence.submitter)} · {ROUTE[e.evidence.route]}
                    {e.evidence.forwarderCall === "executeBatch" ? " (batch)" : ""}
                  </td>
                  <td>{txLink(e.txHash)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details>
            <summary>근무 조건 정규화 JSON · salt · 해시</summary>
            <p className="muted">salt {t.terms.salt}</p>
            <p className="muted">재계산 해시 {t.terms.recomputedHash}</p>
            <p className="muted">온체인 termsHash {t.terms.onchainHash}</p>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{t.terms.json}</pre>
          </details>
          <p className="muted">이 화면과 확인서는 온체인 거래·합의·정산 기록을 보여 주며, 실제 출퇴근이나 업무 수행 사실을 증명하지 않습니다.</p>
        </>
      )}
    </section>
  );
}
