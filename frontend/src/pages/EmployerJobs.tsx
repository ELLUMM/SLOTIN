/**
 * Employer "공고·채용·거래" (MVP M4, DECISIONS.md §15.9): postings grouped by where they stand, applicants with
 * their CareerSBT / SlotIn qualification (re-checked on-chain right before the offer, then hireWorker), and the
 * on-chain actions of each trade in JobPanel (withdraw offer, cancel / expire, completion approval, mutual
 * cancellation, dispute, settlement). Every transaction is gas-sponsored (relayTx; DECISIONS.md §16 F).
 *
 * Deposits (DECISIONS.md §15.19): a draft with a recorded deposit request is recovered automatically when the screen
 * opens (POST /postings/:id/recover every 5 s for up to 2 minutes; "확정 대기" is not a failure). "예치 다시 시도"
 * recovers first and deposits only when the backend finds no deposit. On-chain jobs of the employer linked to no
 * posting (duplicates, drafts whose work start passed) are listed with the refund the chain allows now.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useSession } from "../App.tsx";
import { EMPLOYER_GROUPS, type EmployerGroup, EmployerTodo, postingGroup, useEmployerData } from "../components/employer.tsx";
import { WorkerHistoryPanel } from "../components/History.tsx";
import { JobPanel } from "../components/JobPanel.tsx";
import { conditionShort, QualificationView, qualTag } from "../components/QualificationView.tsx";
import { GasCard } from "../components/RelayLimits.tsx";
import { Card, ClockIcon, Empty, Filters, Metrics, PageTitle, Tag, type Tone, Toast, useMessage, useTick } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, appConfig } from "../lib/api.ts";
import { closeToBoundary } from "../lib/chain-clock.ts";
import { credentialMonthsText } from "../lib/career-status.ts";
import { DepositError, type Recovery, recoveryText, retryDeposit, revokeApproval, waitActivation } from "../lib/deposit.ts";
import { nowSec, shortAddr, slotAmount, timeLeft, workRange } from "../lib/format.ts";
import { escrowIface, fmtTime, JOB_STATUS, type Posting } from "../lib/jobs.ts";
import { relayTx, TxPendingError } from "../lib/relay.ts";

interface UnlinkedJob {
  jobId: string;
  txHash: string;
  status: string;
  wage: string;
  workStart: string;
  workEnd: string;
  postingId: number | null;
  postingTitle: string | null;
  postingActive: boolean;
  reason: "DUPLICATE" | "DRAFT_EXPIRED" | "NOT_ACTIVATABLE" | "UNKNOWN_TERMS";
  action: "cancelJob" | "expireJob" | null;
}
const UNLINKED_REASON: Record<UnlinkedJob["reason"], string> = {
  DUPLICATE: "같은 초안의 중복 예치",
  DRAFT_EXPIRED: "근무 시작이 지나 활성화하지 않은 예치",
  NOT_ACTIVATABLE: "활성화할 수 없는 예치(상태·조건 불일치)",
  UNKNOWN_TERMS: "SlotIn 공고와 연결되지 않은 예치",
};
const ACTION_TEXT = { cancelJob: "공고 취소·예치금 반환", expireJob: "미채용 만료·예치금 반환" } as const;
/** drafts with a deposit request that may have reached the chain are recovered automatically */
const LIVE_ATTEMPT = ["RECEIVED", "SUBMITTED", "UNKNOWN", "SUCCEEDED"];

const toneOf = (state: string): Tone => (/제안|대기|분쟁|검토|미완료/.test(state) ? "warn" : /정산 완료/.test(state) ? "ok" : /종료|마감|취소/.test(state) ? "gray" : "blue");
const METRIC_GROUPS: EmployerGroup[] = ["모집 중", "지원자 검토", "채용 제안", "진행 중인 거래", "완료 승인 대기", "정산 완료"];

export function EmployerJobs() {
  const { user } = useSession();
  const data = useEmployerData();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") ?? "전체";
  const setTab = (t: string) => setParams(t === "전체" ? {} : { tab: t }, { replace: true });
  const [openPanel, setOpenPanel] = useState<number | null>(null);
  const [applicantsOf, setApplicantsOf] = useState<number | null>(null);
  const [historyOf, setHistoryOf] = useState<number | null>(null);
  const [hashInput, setHashInput] = useState<Record<number, string>>({});
  const [pendingApproval, setPendingApproval] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useMessage();
  const [recovery, setRecovery] = useState<Record<number, Recovery | { error: string }>>({});
  const [unlinked, setUnlinked] = useState<{ jobs: UnlinkedJob[]; finished: number; confirming: number } | null>(null);
  const [unlinkedError, setUnlinkedError] = useState("");
  const started = useRef(new Set<number>());
  const location = useLocation();
  useTick();
  const loadUnlinked = () =>
    api<{ jobs: UnlinkedJob[]; finished: number; confirming: number }>("GET", "/employer/unlinked-jobs").then(
      (r) => {
        setUnlinked(r);
        setUnlinkedError("");
      },
      (e: Error) => setUnlinkedError(e.message),
    );
  useEffect(() => {
    const notice = (location.state as { notice?: string } | null)?.notice;
    if (notice) setMsg(notice);
    if (user?.role === "EMPLOYER" && user.walletAddress) loadUnlinked();
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // drafts with a recorded deposit request: recover them (one after the other, each at most 2 minutes)
  useEffect(() => {
    if (!data.loaded) return;
    const due = data.postings.filter((p) => !p.chainJobId && !started.current.has(p.id) && (p.depositAttempts ?? []).some((a) => LIVE_ATTEMPT.includes(a.status)));
    if (due.length === 0) return;
    for (const p of due) started.current.add(p.id);
    let alive = true;
    (async () => {
      let linkedAny = false;
      for (const p of due) {
        if (!alive) return;
        try {
          const r = await waitActivation(p.id, (x) => alive && setRecovery((m) => ({ ...m, [p.id]: x })));
          if (r.state === "ACTIVE") linkedAny = true;
        } catch (e) {
          if (alive) setRecovery((m) => ({ ...m, [p.id]: { error: (e as Error).message } }));
        }
      }
      if (alive && linkedAny) {
        await data.reload();
        loadUnlinked();
      }
    })();
    return () => {
      alive = false;
    };
  }, [data.loaded, data.postings]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;
  const linked = user.walletAddress ?? "";

  const run = async (fn: () => Promise<void>, ok: string, postingId?: number) => {
    setBusy(true);
    try {
      await fn();
      if (ok) setMsg(ok);
    } catch (e) {
      if (e instanceof DepositError) {
        if (e.stage === "createJob") setPendingApproval(e.escrow);
        if (e.txHash && postingId !== undefined) setHashInput((h) => ({ ...h, [postingId]: e.txHash! }));
      }
      // sent but not confirmed / not known yet: not a failure, nothing is re-sent
      const pending = e instanceof TxPendingError || (e instanceof DepositError && e.stage === "pending");
      setMsg(`${pending ? "확정 대기" : "실패"}: ${(e as Error).message}`);
    } finally {
      setBusy(false);
      await data.reload();
      loadUnlinked();
    }
  };
  const hire = (p: Posting, workerId: number) =>
    run(async () => {
      // re-verified on-chain right before the offer
      const check = await api<{ hireWorker: { escrow: string; jobId: string; worker: string } }>("POST", `/postings/${p.id}/hire-check`, { workerId });
      await relayTx({ to: check.hireWorker.escrow, data: escrowIface.encodeFunctionData("hireWorker", [check.hireWorker.jobId, check.hireWorker.worker]), fn: "JobEscrow.hireWorker", label: "채용 제안", linked }, setMsg);
    }, "채용 제안을 보냈습니다. 근로자의 수락을 기다립니다.");
  const retry = (p: Posting) =>
    run(
      async () => {
        const r = await retryDeposit(linked, p, setMsg);
        setRecovery((m) => ({ ...m, [p.id]: r }));
      },
      "예치하고 활성화했습니다.",
      p.id,
    );
  const check = (p: Posting) =>
    run(
      async () => {
        const r = await waitActivation(p.id, (x) => setRecovery((m) => ({ ...m, [p.id]: x })), { maxMs: 0 });
        setMsg(recoveryText(r));
      },
      "",
      p.id,
    ).then(() => undefined);
  const activate = (p: Posting) => run(() => api("POST", `/postings/${p.id}/activate`, { txHash: (hashInput[p.id] ?? "").trim() }).then(() => undefined), "활성화했습니다.");
  const refund = (j: UnlinkedJob) =>
    run(async () => {
      const cfg = await appConfig();
      await relayTx({ to: cfg.contracts.JobEscrow.address, data: escrowIface.encodeFunctionData(j.action!, [j.jobId]), fn: `JobEscrow.${j.action}`, label: `${ACTION_TEXT[j.action!]} (Job #${j.jobId})`, linked }, setMsg);
    }, `Job #${j.jobId}의 예치금을 돌려받았습니다.`);
  const cancelApproval = () =>
    run(async () => {
      await revokeApproval(linked, pendingApproval!, setMsg);
      setPendingApproval(null);
    }, "예치 승인을 취소했습니다.");

  const rows = data.postings.map((p) => ({ p, g: postingGroup(p, data.applicants[p.id]?.list.length ?? 0) }));
  const byGroup = (g: EmployerGroup) => rows.filter((r) => r.g.group === g);
  // "모집 중" includes postings that already have applicants (shown again under "지원자 검토")
  const listOf = (g: EmployerGroup) => (g === "모집 중" ? rows.filter((r) => r.g.group === "모집 중" || r.g.group === "지원자 검토") : byGroup(g));
  const visible = EMPLOYER_GROUPS.filter((g) => (g === "예치 미완료" || g === "종료" ? byGroup(g).length > 0 : true));
  const shownGroups: EmployerGroup[] = tab === "전체" ? visible.filter((g) => g !== "지원자 검토" && g !== "완료 승인 대기") : visible.filter((g) => g === tab);
  if (tab === "전체" && byGroup("완료 승인 대기").length > 0) shownGroups.splice(shownGroups.indexOf("진행 중인 거래") + 1, 0, "완료 승인 대기");

  // applicants view of one posting
  const target = applicantsOf === null ? null : data.postings.find((p) => p.id === applicantsOf) ?? null;
  if (target) {
    const a = data.applicants[target.id];
    return (
      <>
        <WalletBanner linked={user.walletAddress} />
        <p>
          <button type="button" className="link plain" onClick={() => setApplicantsOf(null)}>
            ← 공고·채용·거래
          </button>
        </p>
        <PageTitle sub={`${target.workplaceName} · ${workRange(target.workStart, target.workEnd)} · ${conditionShort(target.conditions, target.workCategoryCode)}`} title={target.title} />
        <Card title={`지원자 목록 ${a?.list.length ?? 0}명`} action={target.open && <span className="deadline">채용 제안 가능 시간까지 <b className="urgent">{timeLeft(target.workStart) ?? "마감"}</b></span>}>
          {target.job?.status === "OFFERED" && <div className="notice info">제안 중에는 다른 제안을 보낼 수 없습니다. 먼저 제안을 철회하세요.</div>}
          {target.open && closeToBoundary(BigInt(target.workStart)) !== null && (
            <div className="notice warn" role="status">
              근무 시작까지 30초 미만입니다. 채용 제안은 근무 시작 전까지 보낼 수 있지만, 블록에 담기기 전에 근무 시작 시각이 지나면 거부될 수 있습니다.
            </div>
          )}
          {a?.offeredNonApplicant && <div className="notice error">지원자가 아닌 주소에 채용 제안이 되어 있습니다.</div>}
          {!a || a.list.length === 0 ? (
            <Empty>지원자가 없습니다.</Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>지원자</th>
                    <th>해당 업종 경력</th>
                    <th>정산 완료 거래</th>
                    <th>지원 조건</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {a.list.map((x) => (
                    <Fragment key={x.id}>
                      <tr>
                        <td>
                          <b>근로자 #{x.workerId}</b>
                          <br />
                          <span className="muted small">{shortAddr(x.wallet)}</span>
                        </td>
                        <td>{credentialMonthsText(x.qualification)}</td>
                        <td>{x.qualification.slotin.value ?? "?"}건</td>
                        <td>{qualTag(x.qualification)}</td>
                        <td className="right">
                          <div className="actions">
                            {x.offered && <Tag tone="warn">{target.job?.status === "OFFERED" ? "채용 제안 중" : target.job?.status === "HIRED" ? "채용 확정" : "채용 진행"}</Tag>}
                            <button type="button" className="btn small" aria-expanded={historyOf === x.id} onClick={() => setHistoryOf(historyOf === x.id ? null : x.id)}>
                              이력
                            </button>
                            {target.open && (
                              <button type="button" className="btn small primary" disabled={busy || !x.qualification.eligible} title={x.qualification.eligible ? "" : x.qualification.verdict === "UNVERIFIABLE" ? "검증 불가로 제안 불가" : "조건 미충족으로 제안 불가"} onClick={() => hire(target, x.workerId)}>
                                채용 제안
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {historyOf === x.id && (
                        <tr>
                          <td colSpan={5}>
                            <div className="stack">
                              <QualificationView q={x.qualification} />
                              <WorkerHistoryPanel userId={x.workerId} title={`근로자 #${x.workerId}의 SlotIn 거래 이력 (집계)`} />
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        {target.chainJobId && (
          <Card title="거래 상태" className="gap-top">
            <JobPanel key={`${target.chainJobId}-${target.job?.status}-${target.job?.offerNonce}`} jobId={target.chainJobId} linked={linked} onChange={data.reload} />
          </Card>
        )}
        <Toast msg={msg} onClose={() => setMsg("")} />
      </>
    );
  }

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle
        sub="공고부터 채용과 정산까지 한곳에서 관리하세요."
        title="공고·채용·거래"
        action={
          <button type="button" className="btn primary" onClick={() => navigate("/employer/postings/new")}>
            + 새 공고 등록
          </button>
        }
      />
      <Metrics items={METRIC_GROUPS.map((g) => ({ label: g, value: `${listOf(g).length}건` }))} active={tab} onPick={(l) => setTab(tab === l ? "전체" : l)} />
      <Filters items={["전체", ...visible]} value={tab} onChange={setTab} />
      {pendingApproval && (
        <div className="notice warn row">
          <span>공고 등록(createJob)이 실패해 예치 승인만 남아 있습니다.</span>
          <button type="button" className="btn small" disabled={busy} onClick={cancelApproval}>
            승인 취소
          </button>
        </div>
      )}
      {unlinkedError && (
        <div className="notice warn row">
          <span>연결되지 않은 온체인 공고를 확인하지 못했습니다 ({unlinkedError}).</span>
          <button type="button" className="btn small" onClick={loadUnlinked}>
            다시 확인
          </button>
        </div>
      )}
      {unlinked && unlinked.jobs.length > 0 && (
        <Card title={`연결되지 않은 온체인 공고 ${unlinked.jobs.length}건`} className="unlinked-card" action={<span className="muted small">SlotIn 공고에 연결되지 않은 내 예치금</span>}>
          <div className="stack">
            {unlinked.jobs.map((j) => (
              <div key={j.jobId} className="row">
                <div className="job-main">
                  <div className="left">
                    <Tag tone="warn">{UNLINKED_REASON[j.reason]}</Tag>
                    <strong>
                      Job #{j.jobId}
                      {j.postingTitle ? ` · ${j.postingTitle}` : ""}
                    </strong>
                    <span className="muted small">{JOB_STATUS[j.status] ?? j.status}</span>
                  </div>
                  <p className="muted small">
                    {slotAmount(j.wage)} SLOT · 근무 시작 {fmtTime(j.workStart)}
                    {j.postingActive ? " · 같은 공고는 다른 온체인 공고로 정상 활성화됨" : ""} · tx {shortAddr(j.txHash)}
                  </p>
                </div>
                <div className="actions">
                  {j.action ? (
                    <button type="button" className="btn small primary" disabled={busy} onClick={() => refund(j)}>
                      {ACTION_TEXT[j.action]}
                    </button>
                  ) : (
                    <span className="muted small">채용 이후 단계라 상세 화면에서 처리합니다</span>
                  )}
                  <Link className="btn small" to={`/trades/${j.jobId}`}>
                    상세
                  </Link>
                </div>
              </div>
            ))}
          </div>
          <p className="muted small gap-top">
            반환 방법은 체인 시각 기준입니다: 근무 시작 전에는 공고 취소, 근무 시작 후에는 미채용 만료 처리. 이미 반환·정산된 {unlinked.finished}건은 표시하지 않습니다{unlinked.confirming > 0 ? ` · 확정 대기 ${unlinked.confirming}건` : ""}.
          </p>
        </Card>
      )}
      <div className="layout grouped-layout">
        {data.loaded && shownGroups.length > 0 && (
          <div className="group-heading">
            <h2>
              {shownGroups[0]} <span className="blue">{listOf(shownGroups[0]).length}</span>
            </h2>
          </div>
        )}
        <div className="stack group-list">
          {data.error && <div className="notice error">{data.error}</div>}
          {!data.loaded && <Card><Empty>불러오는 중…</Empty></Card>}
          {data.loaded &&
            shownGroups.map((g, gi) => {
              const list = listOf(g);
              return (
                <section key={g} className="stack" aria-label={g}>
                  {gi > 0 && (
                    <h2>
                      {g} <span className="blue">{list.length}</span>
                    </h2>
                  )}
                  {list.length === 0 && <Card><Empty /></Card>}
                  {list.map(({ p, g: info }) => {
                    const rec = recovery[p.id];
                    const recState = rec && "state" in rec ? rec.state : null;
                    // display only (the backend judges the deposit by the chain time)
                    const draftExpired = !p.chainJobId && (recState === "EXPIRED" || nowSec() >= Number(p.workStart));
                    const canRetry = !p.chainJobId && !draftExpired && recState !== "PENDING" && recState !== "BLOCKED" && recState !== "UNRESOLVED";
                    const stateText = !p.chainJobId ? (recState === "PENDING" ? "확정 대기" : draftExpired ? "예치 기한 만료" : info.state) : info.state;
                    const count = data.applicants[p.id]?.list.length ?? 0;
                    const left = info.deadline ? timeLeft(info.deadline.at) : null;
                    const open = openPanel === p.id;
                    return (
                      <Card key={p.id} className="compact">
                        <div className="row">
                          <div className="job-main">
                            <div className="left">
                              <Tag tone={draftExpired ? "gray" : toneOf(stateText)}>{stateText}</Tag>
                              <strong>{p.title}</strong>
                              {p.integrity && !p.integrity.ok && <Tag tone="bad">근무 조건 무결성 실패</Tag>}
                            </div>
                            <p className="muted small">
                              {p.workplaceName} · {p.workLocation}
                              {p.job?.worker && p.job.status !== "FUNDED" ? ` · 근로자 ${shortAddr(p.job.worker)}` : ""}
                            </p>
                            <div className="time small">
                              <ClockIcon />
                              <span>{workRange(p.workStart, p.workEnd)}</span>
                              <span aria-hidden="true">|</span>
                              <b>{slotAmount(p.wage)} SLOT</b>
                            </div>
                          </div>
                          <div className="actions">
                            {info.deadline && (
                              <span className="deadline">
                                {info.deadline.label} <b className={info.group === "지원자 검토" || info.group === "완료 승인 대기" ? "urgent" : ""}>{left ?? "지남"}</b>
                              </span>
                            )}
                            {p.chainJobId && p.open && <b className="blue small">지원자 {count}명</b>}
                            {p.chainJobId && (p.open || count > 0) && (
                              <button type="button" className={`btn small ${p.open ? "primary" : ""}`} onClick={() => setApplicantsOf(p.id)}>
                                지원자 확인
                              </button>
                            )}
                            {p.chainJobId && (
                              <button type="button" className={`btn small ${info.group === "완료 승인 대기" ? "primary" : ""}`} aria-expanded={open} onClick={() => setOpenPanel(open ? null : p.id)}>
                                {open ? "닫기" : info.group === "완료 승인 대기" ? "완료 승인" : "처리하기"}
                              </button>
                            )}
                            {p.chainJobId && p.job?.status !== "FUNDED" && (
                              <Link className="btn small" to={`/trades/${p.chainJobId}`}>
                                상세
                              </Link>
                            )}
                            {!p.chainJobId && (
                              <button type="button" className="btn small" disabled={busy} onClick={() => check(p)}>
                                예치 상태 확인
                              </button>
                            )}
                            {canRetry && (
                              <button type="button" className="btn small primary" disabled={busy} onClick={() => retry(p)}>
                                예치 다시 시도
                              </button>
                            )}
                          </div>
                        </div>
                        {!p.chainJobId && (
                          <div className="expand">
                            {rec && <div className={`notice ${"error" in rec || recState === "EXPIRED" || recState === "BLOCKED" || recState === "UNRESOLVED" ? "warn" : "info"}`}>{"error" in rec ? `예치 상태 확인 실패: ${rec.error} (다시 예치하지 않았습니다)` : recoveryText(rec)}</div>}
                            {!rec && draftExpired && <div className="notice warn">근무 시작 시각이 지나 이 초안은 예치·활성화할 수 없습니다. 예치된 금액이 있으면 위의 '연결되지 않은 온체인 공고'에서 돌려받으세요.</div>}
                            <label className="field">
                              공고 등록 트랜잭션 해시로 활성화
                              <div className="inline-field">
                                <input className="input mono" placeholder="0x…" value={hashInput[p.id] ?? ""} onChange={(e) => setHashInput({ ...hashInput, [p.id]: e.target.value })} />
                                <button type="button" className="btn" disabled={busy || !(hashInput[p.id] ?? "").trim()} onClick={() => activate(p)}>
                                  활성화
                                </button>
                              </div>
                              <span className="hint">예치는 완료됐지만 활성화에 실패한 경우에만 사용합니다.</span>
                            </label>
                          </div>
                        )}
                        {open && p.chainJobId && (
                          <div className="expand">
                            <JobPanel key={`${p.chainJobId}-${p.job?.status}-${p.job?.offerNonce}`} jobId={p.chainJobId} linked={linked} onChange={data.reload} />
                          </div>
                        )}
                      </Card>
                    );
                  })}
                </section>
              );
            })}
        </div>
        <aside className="stack group-side">
          <EmployerTodo postings={data.postings} applicants={data.applicants} />
          <GasCard />
        </aside>
      </div>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
