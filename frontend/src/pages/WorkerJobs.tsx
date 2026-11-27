/**
 * Worker trade screen (MVP M4): postings (on-chain state), the work terms (canonical text; the worker
 * computes its hash), applying (CareerSBT qualification checked by the backend from the chain), accepting an
 * offer with acceptHire(jobId, offerNonce, termsHash computed here) — the contract refuses a different hash —
 * and the wage payment result. Transactions are gas-sponsored (relayTx; no ETH needed).
 */
import { formatUnits, keccak256 } from "ethers";
import { JobPanel } from "../components/JobPanel.tsx";
import { useEffect, useState } from "react";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { useSession } from "../App.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { faucetBlockedReason, RelayLimitsPanel, useRelayLimits } from "../components/RelayLimits.tsx";
import { faucetOffered } from "../lib/relay-state.ts";
import { api, appConfig } from "../lib/api.ts";
import { CATEGORY, conditionText, fmtTime, JOB_STATUS, type Posting, type Qualification, tokenIface } from "../lib/jobs.ts";
import { QualificationView } from "../components/QualificationView.tsx";
import { relayTx } from "../lib/relay.ts";
import { Link } from "react-router";
import { EmployerHistoryPanel, WorkerHistoryPanel } from "../components/History.tsx";
import { browserProvider } from "../lib/wallet.ts";

interface MyApplication {
  id: number;
  appliedAt: string;
  posting: Posting;
  offeredToMe: boolean;
}

export function WorkerJobs() {
  const { user } = useSession();
  const [postings, setPostings] = useState<Posting[]>([]);
  const [mine, setMine] = useState<MyApplication[]>([]);
  const [detail, setDetail] = useState<{ posting: Posting; hash: string } | null>(null);
  const [balance, setBalance] = useState("");
  const [msg, setMsg] = useState("");
  const [statsOf, setStatsOf] = useState<number | null>(null);
  const [eligibility, setEligibility] = useState<Record<number, Qualification>>({});
  const relayLimits = useRelayLimits();

  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));
  async function refresh() {
    setPostings((await api<{ postings: Posting[] }>("GET", "/postings")).postings);
    // my judgment for every posting in one request (my SBT and SlotIn history are read once)
    setEligibility((await api<{ eligibility: Record<number, Qualification> }>("GET", "/postings/eligibility")).eligibility);
    const apps = (await api<{ applications: MyApplication[] }>("GET", "/applications")).applications;
    // the terms text of jobs offered to / held by me, for the acceptance check computed in the browser
    const withTerms = await Promise.all(apps.map(async (a) => (a.offeredToMe ? { ...a, posting: (await api<{ posting: Posting }>("GET", `/postings/${a.posting.id}`)).posting } : a)));
    setMine(withTerms);
    if (user?.walletAddress && window.ethereum) {
      const cfg = await appConfig();
      const raw = await browserProvider().call({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("balanceOf", [user.walletAddress]) });
      setBalance(formatUnits(BigInt(raw), 18));
    }
  }
  useEffect(() => {
    if (user?.role === "WORKER") refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "WORKER") return <section>근로자 계정으로 로그인하세요.</section>;
  const linked = user.walletAddress ?? "";

  const open = (id: number) =>
    say(
      api<{ posting: Posting }>("GET", `/postings/${id}`).then(({ posting }) => setDetail({ posting, hash: keccak256(new TextEncoder().encode(posting.termsJson!)) })),
    );
  const apply = (id: number) => say(api("POST", `/postings/${id}/applications`, {}).then(refresh), "지원했습니다.");
  const faucet = () =>
    say(
      (async () => {
        const cfg = await appConfig();
        await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("faucet", []), fn: "MockToken.faucet", label: "테스트 토큰 받기", linked }, setMsg);
        await refresh();
      })(),
      "테스트 토큰 1000 SLOT을 받았습니다.",
    );

  const doc = detail?.posting.termsJson ? parseCanonicalTerms(detail.posting.termsJson) : null;
  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <section>
        <h2>모집 중인 공고</h2>
        <p className="muted">테스트 토큰 잔액: {balance || "-"} SLOT · 지원 조건은 공고 업종의 경력증명(SBT) 인정 개월 수이며, 철회된 경력증명으로는 지원할 수 없습니다.</p>
        <button onClick={() => say(refresh())}>새로고침</button>
        {faucetOffered(user?.role) && (
          <>
            <button onClick={faucet} disabled={faucetBlockedReason(relayLimits) !== null} title={faucetBlockedReason(relayLimits) ?? ""}>
              테스트 토큰 받기
            </button>
            {faucetBlockedReason(relayLimits) && <span className="muted"> {faucetBlockedReason(relayLimits)}</span>}
          </>
        )}
        <RelayLimitsPanel limits={relayLimits} />
        <ul>
          {postings.map((p) => (
            <li key={p.id}>
              #{p.id} {p.title} · {p.workplaceName} · {formatUnits(BigInt(p.wage), 18)} SLOT · {fmtTime(p.workStart)} ~ {fmtTime(p.workEnd)} · {CATEGORY[p.workCategoryCode - 1]} · {conditionText(p.conditions)} ·{" "}
              {p.open ? <span className="ok">모집 중</span> : <span className="muted">{JOB_STATUS[p.job?.status ?? ""] ?? "마감"}</span>}
              <button onClick={() => open(p.id)}>근무 조건</button>
              {p.employerUserId !== null && <button onClick={() => setStatsOf(statsOf === p.id ? null : p.id)}>사업주 거래 이력</button>}
              {statsOf === p.id && p.employerUserId !== null && <EmployerHistoryPanel userId={p.employerUserId} lazy={false} />}
              {p.open && eligibility[p.id] && (
                <>
                  {" "}
                  <QualificationView q={eligibility[p.id]} />
                </>
              )}
              {p.open && !mine.some((m) => m.posting.id === p.id) && eligibility[p.id]?.verdict === "QUALIFIED" && <button onClick={() => apply(p.id)}>지원</button>}
            </li>
          ))}
        </ul>
      </section>

      {detail && doc && (
        <section>
          <h2>근무 조건 원문 — #{detail.posting.id}</h2>
          <p>
            {doc.title} · {doc.workplaceName} · {doc.workLocation}
          </p>
          <p>
            급여 {formatUnits(BigInt(doc.wage), 18)} SLOT · {fmtTime(doc.workStart)} ~ {fmtTime(doc.workEnd)} · {CATEGORY[Number(doc.workCategoryCode) - 1]}
            {doc.breakMinutes !== undefined && ` · 휴게 ${doc.breakMinutes}분`}
            {doc.duties && ` · 업무: ${doc.duties}`}
          </p>
          <p className="muted">근무 조건 해시(이 브라우저에서 계산): {detail.hash}</p>
          {detail.posting.integrity && <p className={detail.posting.integrity.ok ? "ok" : "fail"}>{detail.posting.integrity.ok ? "온체인 일자리와 근무 조건이 일치합니다" : `불일치: ${detail.posting.integrity.problems.join(", ")}`}</p>}
          <p className="muted">채용 제안을 받으면 "내 지원·채용"에서 이 원문과 온체인 값을 브라우저에서 다시 대조한 뒤 수락할 수 있습니다(불일치 시 수락 불가).</p>
        </section>
      )}

      <section>
        <h2>내 지원·채용</h2>
        <ul>
          {mine.map((a) => (
            <li key={a.id}>
              #{a.posting.id} {a.posting.title} · 지원 {a.appliedAt.slice(0, 16).replace("T", " ")} · {JOB_STATUS[a.posting.job?.status ?? ""] ?? a.posting.job?.status}
              {a.offeredToMe && a.posting.chainJobId && <JobPanel key={`${a.posting.chainJobId}-${a.posting.job?.status}-${a.posting.job?.offerNonce}`} jobId={a.posting.chainJobId} linked={linked} termsJson={a.posting.termsJson} onChange={refresh} />}
              {a.offeredToMe && a.posting.job?.status === "PAID" && <span className="ok"> · 급여를 받았습니다</span>}
              {a.offeredToMe && a.posting.chainJobId && a.posting.job?.status !== "OFFERED" && (
                <>
                  {" "}
                  · <Link to={`/trades/${a.posting.chainJobId}`}>거래 상세·확인서</Link>
                </>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <WorkerHistoryPanel userId={user.id} title="내 SlotIn 근무 이력 (내부 거래 경력, 외부 경력증명 SBT와 별도)" />
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
