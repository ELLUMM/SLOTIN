/**
 * One trade's on-chain history for its parties (IMPLEMENTATION_PLAN B1, B4, B5): progress steps, the actions
 * available now (JobPanel), the certificate PDF, and — folded — every JobEscrow event with the acting account,
 * the requester (signer) and the submitter (relayer when sponsored), offers / cancellations / settlements and the
 * terms integrity. Read at one fixed block by the backend.
 */
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useSession } from "../App.tsx";
import { JobPanel } from "../components/JobPanel.tsx";
import { Card, Detail, PageTitle, Tag } from "../components/ui.tsx";
import { dateTime, shortAddr, slotAmount, workRange } from "../lib/format.ts";
import { COMPLETION, downloadCertificate, EVENT_LABEL, jobTimeline, ROUTE, short, type Timeline } from "../lib/history.ts";
import { JOB_STATUS } from "../lib/jobs.ts";

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function TradeDetail() {
  const { jobId = "" } = useParams();
  const { user } = useSession();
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
  const certificate = () => {
    setMsg("확인서 생성 중…");
    downloadCertificate(jobId).then(() => setMsg("확인서를 내려받았습니다(서비스에 저장하지 않음)."), (e: Error) => setMsg(`실패: ${e.message}`));
  };
  const back = user?.role === "EMPLOYER" ? ["/employer/jobs", "공고·채용·거래"] : ["/trades", "내 지원·거래"];
  const txLink = (h: string, label?: string) =>
    t?.explorerTx ? (
      <a href={`${t.explorerTx}${h}`} target="_blank" rel="noreferrer">
        {label ?? short(h)}
      </a>
    ) : (
      <span className="mono" title={h}>
        {short(h)}
      </span>
    );

  if (t === null)
    return (
      <>
        <p>
          <Link className="link plain" to={back[0]}>
            ← {back[1]}
          </Link>
        </p>
        <PageTitle title={`거래 #${jobId}`} />
        <Card>
          <p className={msg.startsWith("실패") ? "fail" : "muted"}>{msg || "불러오는 중…"}</p>
          {msg.startsWith("실패") && (
            <button type="button" className="btn gap-top" onClick={load}>
              다시 시도
            </button>
          )}
        </Card>
      </>
    );

  const partyOf = (addr: string) => (same(addr, t.job.employer) ? "사업주" : same(addr, t.hiredWorker) || same(addr, t.job.worker) ? "근로자" : shortAddr(addr));
  const ev = (name: string) => t.events.filter((e) => e.name === name).at(-1);
  const created = ev("JobCreated");
  const offered = ev("WorkerOffered");
  const hired = ev("WorkerHired");
  const ended = hired && Number(t.snapshot.timestamp) >= Number(t.job.workEnd);
  const steps: { label: string; done: boolean; who?: string; at?: string | null; tx?: string }[] = [
    { label: "급여 예치 및 공고 등록", done: !!created, who: created && partyOf(created.actor), at: created?.timestamp, tx: created?.txHash },
    { label: "채용 제안", done: !!offered, who: offered && partyOf(offered.actor), at: offered?.timestamp, tx: offered?.txHash },
    { label: "채용 수락 및 합의 확정", done: !!hired, who: hired && partyOf(hired.actor), at: hired?.timestamp, tx: hired?.txHash },
    { label: "약정 근무 종료", done: !!ended, at: ended ? t.job.workEnd : null },
    { label: t.final ? (COMPLETION[t.final.completionType] ?? "거래 종료") : "근무 완료 승인 · 급여 정산", done: !!t.final, who: t.final ? `${slotAmount(t.final.amount)} SLOT → ${partyOf(t.final.recipient)}` : undefined, at: t.final?.timestamp, tx: t.final?.txHash },
  ];
  const lastDone = steps.map((s) => s.done).lastIndexOf(true);
  const paid = t.job.status === "PAID";
  const isParty = same(user?.walletAddress, t.job.employer) || same(user?.walletAddress, t.job.worker);
  const statusTone = paid ? "ok" : t.job.status === "DISPUTED" || t.job.status === "OFFERED" ? "warn" : t.job.status === "CANCELLED" || t.job.status === "REFUNDED" ? "gray" : "blue";

  return (
    <>
      <p>
        <Link className="link plain" to={back[0]}>
          ← {back[1]}
        </Link>{" "}
        <span className="muted">/ 거래 #{jobId}</span>
      </p>
      <div className="title-row">
        <div>
          <div className="left">
            <h1>{t.posting.title}</h1>
            <Tag tone={statusTone}>{JOB_STATUS[t.job.status] ?? t.job.status}</Tag>
          </div>
          <p className="muted">
            {t.posting.workplaceName} · 거래 #{jobId}
          </p>
        </div>
        <button type="button" className="btn" onClick={load}>
          새로고침
        </button>
      </div>
      {msg && <div className={`notice ${msg.startsWith("실패") ? "error" : "info"}`}>{msg}</div>}

      <Card>
        <div className="info-grid">
          <div>
            <span className="label">사업장</span>
            <br />
            <b>{t.posting.workplaceName}</b>
          </div>
          <div>
            <span className="label">근무 위치</span>
            <br />
            <b>{t.posting.workLocation}</b>
          </div>
          <div>
            <span className="label">근무 시간</span>
            <br />
            <b>{workRange(t.job.workStart, t.job.workEnd)}</b>
          </div>
          <div>
            <span className="label">{paid ? "정산 금액" : "합의 급여"}</span>
            <br />
            <b>{slotAmount(t.job.wage)} SLOT</b>
          </div>
        </div>
      </Card>

      <div className="split gap-top">
        <div className="stack">
          {isParty && user?.walletAddress && (
            <Card title="지금 할 수 있는 작업">
              <JobPanel jobId={jobId} linked={user.walletAddress} onChange={load} />
            </Card>
          )}
          <Card title="근무 거래 확인서">
            <Detail label="거래 번호">#{jobId}</Detail>
            <Detail label="사업장">{t.posting.workplaceName}</Detail>
            <Detail label="근무 일시">{workRange(t.job.workStart, t.job.workEnd)}</Detail>
            <Detail label="정산 상태">{t.final ? (COMPLETION[t.final.completionType] ?? t.final.completionType) : (JOB_STATUS[t.job.status] ?? t.job.status)}</Detail>
            <hr className="rule" />
            <p className="muted small">근무 조건, 정산 금액, 합의 기록이 정리된 확인서입니다. 온체인 기록을 보여 주며 실제 출퇴근이나 업무 수행 사실을 증명하지는 않습니다.</p>
            <button type="button" className="btn primary wide" onClick={certificate}>
              근무 거래 확인서 PDF 다운로드
            </button>
          </Card>
        </div>
        <Card title="거래 진행 내역">
          {steps.map((s, i) => (
            <div key={s.label + i} className={`event ${i === lastDone ? "latest" : !s.done ? "pending" : ""}`}>
              <span className="dot">{s.done ? "✓" : "○"}</span>
              <div className="job-main">
                <b>{s.label}</b>
                {i === lastDone && <span className="current-label">최근 완료</span>}
                <p className="muted small">{s.done ? [s.who, s.at ? dateTime(s.at) : null].filter(Boolean).join(" · ") : "처리 대기"}</p>
              </div>
              {s.done && s.tx && <span className="small">{txLink(s.tx, "증빙 보기 ↗")}</span>}
            </div>
          ))}
        </Card>
      </div>

      <Card className="gap-top">
        <details>
          <summary>트랜잭션 기록 보기</summary>
          <div className="stack gap-top">
            <p className="muted small">
              기준 블록 #{t.snapshot.blockNumber} ({dateTime(t.snapshot.timestamp)}) · {t.network} (chainId {t.chainId}) · JobEscrow <span className="mono">{t.contracts.JobEscrow}</span>
            </p>
            <p className="small">
              사업주 <span className="mono">{t.job.employer}</span> · 근로자(채용 확정) <span className="mono">{t.hiredWorker ?? "없음"}</span>
            </p>
            <p className={`small ${t.terms.integrity.ok ? "ok" : "fail"}`}>
              근무 조건 무결성: {t.terms.integrity.ok ? "DB 원문 해시와 온체인 값이 모두 일치" : `불일치 (${t.terms.integrity.problems.join(", ")})`}
              {t.terms.accepted && ` · 수락 시 해시 ${t.terms.accepted.matchesOnchain ? "일치" : "불일치"} (제안 ${t.terms.accepted.offerNonce})`}
            </p>
            <p className="muted small">
              예치: {t.deposit?.matchesWage ? `${slotAmount(t.deposit.amount)} SLOT (${short(t.deposit.from)} → JobEscrow)` : "확인 못 함"}
              {t.payout && ` · 지급·반환 이체: ${t.payout.matchesAmount ? `${slotAmount(t.payout.amount)} SLOT → ${short(t.payout.to)}` : "확인 못 함"}`}
            </p>
            {t.offers.length > 0 && (
              <p className="small">
                채용 제안:{" "}
                {t.offers
                  .map((o) => `제안 ${o.nonce} → ${short(o.worker)} (${({ PENDING: "응답 대기", WITHDRAWN: "철회", REJECTED: "거절", HIRED: "수락", CLOSED: "거래 종료로 마감" } as Record<string, string>)[o.outcome] ?? o.outcome})`)
                  .join(" · ")}
              </p>
            )}
            {t.cancellations.length > 0 && (
              <p className="small">
                상호 취소 요청:{" "}
                {t.cancellations.map((c) => `요청 ${c.nonce} · ${short(c.requester)} (${({ PENDING: "응답 대기", REJECTED: "거절", AGREED: "동의", UNANSWERED: "응답 없이 종료" } as Record<string, string>)[c.outcome] ?? c.outcome})`).join(" · ")}
              </p>
            )}
            {t.dispute && (
              <p className="small">
                이의 제기: {short(t.dispute.actor)} · {t.dispute.timestamp && dateTime(t.dispute.timestamp)}
              </p>
            )}
            {t.settlements.length > 0 && (
              <p className="small">
                정산안:{" "}
                {t.settlements
                  .map((s) => `정산안 ${s.nonce} · ${short(s.proposer)} · ${s.outcome === "PAY_WORKER" ? "근로자 전액 지급" : "사업주 전액 반환"} (${({ PENDING: "응답 대기", REJECTED: "거절", WITHDRAWN: "철회", AGREED: "동의" } as Record<string, string>)[s.result] ?? s.result})`)
                  .join(" · ")}
              </p>
            )}
            <div className="table-wrap">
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
                      <td className="nowrap">{dateTime(e.timestamp)}</td>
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
            </div>
            <p className="muted small">행위자 = 컨트랙트가 기록한 계정 · 요청자 = 직접 호출자 또는 대납 요청 서명자 · 제출자 = 트랜잭션을 보낸 계정(대납 시 SlotIn relayer)</p>
            <details>
              <summary>근무 조건 정규화 JSON · salt · 해시</summary>
              <p className="mono gap-top">salt {t.terms.salt}</p>
              <p className="mono">재계산 해시 {t.terms.recomputedHash}</p>
              <p className="mono">온체인 termsHash {t.terms.onchainHash}</p>
              <pre>{t.terms.json}</pre>
            </details>
          </div>
        </details>
      </Card>
    </>
  );
}
