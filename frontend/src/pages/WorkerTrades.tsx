/**
 * Worker "내 지원·거래": my applications grouped by where they stand (offer, trade in progress, applied, settled,
 * closed). Every on-chain action (accept / reject an offer, mutual cancellation, payment claim, dispute,
 * settlement) is done in JobPanel, which reads the chain and offers exactly the actions allowed now; accepting
 * checks the terms text against the chain in this browser first. Transactions are gas-sponsored.
 */
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useSession } from "../App.tsx";
import { JobPanel } from "../components/JobPanel.tsx";
import { GasCard } from "../components/RelayLimits.tsx";
import { Card, ClockIcon, Empty, Filters, Metrics, PageTitle, Tag, type Tone, Toast, useMessage, useTick } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { classify, type Classified, type MyApplication, useWorkerData, WORKER_GROUPS, type WorkerGroup, WorkerTodo } from "../components/worker.tsx";
import { slotAmount, timeLeft, workRange } from "../lib/format.ts";

const toneOf = (state: string): Tone => (/제안|대기|분쟁/.test(state) ? "warn" : /정산 완료/.test(state) ? "ok" : /종료|마감|취소|환불/.test(state) ? "gray" : "blue");

export function WorkerTrades() {
  const { user } = useSession();
  const data = useWorkerData();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") ?? "전체";
  const setTab = (t: string) => setParams(t === "전체" ? {} : { tab: t }, { replace: true });
  const [openPanel, setOpenPanel] = useState<number | null>(null);
  const [msg, setMsg] = useMessage();
  useTick();
  if (user === null) return null;
  const linked = user.walletAddress ?? "";

  const rows = data.apps.map((a) => ({ a, c: classify(a) }));
  const groups = WORKER_GROUPS.map((g) => [g, rows.filter((r) => r.c.group === g).sort((x, y) => (x.c.deadline?.at ?? Infinity) - (y.c.deadline?.at ?? Infinity))] as const);
  const shown = tab === "전체" ? groups : groups.filter(([g]) => g === tab);

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle sub="지원부터 채용, 근무 및 급여 정산까지" title="내 지원·거래" />
      <Metrics items={groups.filter(([g]) => g !== "종료").map(([g, r]) => ({ label: g, value: `${r.length}건` }))} active={tab} onPick={(l) => setTab(tab === l ? "전체" : l)} />
      <Filters items={["전체", ...WORKER_GROUPS]} value={tab} onChange={setTab} />
      <div className="layout grouped-layout">
        {data.loaded && shown.length > 0 && (
          <div className="group-heading">
            <h2>
              {shown[0][0]} <span className="blue">{shown[0][1].length}</span>
            </h2>
          </div>
        )}
        <div className="stack group-list">
          {data.error && <div className="notice error">{data.error}</div>}
          {!data.loaded && <Card><Empty>불러오는 중…</Empty></Card>}
          {data.loaded &&
            shown.map(([g, list], gi) => (
              <section key={g} className="stack" aria-label={g}>
                {gi > 0 && (
                  <h2>
                    {g} <span className="blue">{list.length}</span>
                  </h2>
                )}
                {list.length === 0 ? (
                  <Card><Empty /></Card>
                ) : (
                  list.map(({ a, c }) => <TradeCard key={a.id} a={a} c={c} group={g} linked={linked} open={openPanel === a.id} onToggle={() => setOpenPanel(openPanel === a.id ? null : a.id)} onChange={data.reload} />)
                )}
              </section>
            ))}
        </div>
        <aside className="stack group-side">
          <WorkerTodo apps={data.apps} />
          <GasCard />
        </aside>
      </div>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}

function TradeCard({ a, c, group, linked, open, onToggle, onChange }: { a: MyApplication; c: Classified; group: WorkerGroup; linked: string; open: boolean; onToggle: () => void; onChange: () => void }) {
  const p = a.posting;
  const left = c.deadline ? timeLeft(c.deadline.at) : null;
  const actionable = a.offeredToMe && p.chainJobId && (group === "채용 제안" || group === "진행 중인 거래");
  const hasDetail = a.offeredToMe && p.chainJobId && group !== "채용 제안";
  return (
    <Card className="compact">
      <div className="row">
        <div className="job-main">
          <div className="left">
            <Tag tone={toneOf(c.state)}>{c.state}</Tag>
            <strong>{p.title}</strong>
          </div>
          <p className="muted small">
            {p.workplaceName} · {p.workLocation}
          </p>
          <div className="time small">
            <ClockIcon />
            <span>{workRange(p.workStart, p.workEnd)}</span>
            <span aria-hidden="true">|</span>
            <b>{slotAmount(p.wage)} SLOT</b>
          </div>
        </div>
        <div className="actions">
          {c.deadline && (
            <span className="deadline">
              {c.deadline.label} <b className={group === "채용 제안" ? "urgent" : ""}>{left ?? "지남"}</b>
            </span>
          )}
          {actionable && (
            <button type="button" className={`btn small ${group === "채용 제안" ? "primary" : ""}`} aria-expanded={open} onClick={onToggle}>
              {open ? "닫기" : group === "채용 제안" ? "수락·거절" : "처리하기"}
            </button>
          )}
          {hasDetail && (
            <Link className="btn small" to={`/trades/${p.chainJobId}`}>
              상세
            </Link>
          )}
        </div>
      </div>
      {open && p.chainJobId && (
        <div className="expand">
          <JobPanel key={`${p.chainJobId}-${p.job?.status}-${p.job?.offerNonce}`} jobId={p.chainJobId} linked={linked} termsJson={p.termsJson} onChange={onChange} />
        </div>
      )}
    </Card>
  );
}
