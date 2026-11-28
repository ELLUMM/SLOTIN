/**
 * Worker "공고 찾기" (MVP M4): open postings (on-chain state) with my hiring-condition judgment, the work terms
 * (canonical text; the worker computes its hash) and applying (qualification checked by the backend from the
 * chain). Accepting an offer happens in "내 지원·거래" (JobPanel, terms hash computed in this browser).
 */
import { keccak256 } from "ethers";
import { useState } from "react";
import { useNavigate } from "react-router";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { useSession } from "../App.tsx";
import { EmployerHistoryPanel } from "../components/History.tsx";
import { conditionShort, JudgeLine, QualificationView } from "../components/QualificationView.tsx";
import { GasCard } from "../components/RelayLimits.tsx";
import { Card, ClockIcon, Detail, Empty, Modal, PageTitle, Tag, Toast, useMessage, useTick } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { usePendingConsent, useWorkerData, WorkerTodo } from "../components/worker.tsx";
import { api } from "../lib/api.ts";
import { validMonths } from "../lib/career-status.ts";
import { slotAmount, urgentLabel, workRange } from "../lib/format.ts";
import { CATEGORY, type Posting } from "../lib/jobs.ts";

export function WorkerJobs() {
  const { user } = useSession();
  const navigate = useNavigate();
  const data = useWorkerData();
  const consent = usePendingConsent();
  const [selected, setSelected] = useState<string[]>(CATEGORY);
  const [detail, setDetail] = useState<{ posting: Posting; hash: string } | null>(null);
  const [msg, setMsg, say] = useMessage();
  const [busy, setBusy] = useState(false);
  useTick();
  if (user === null) return null;

  const applied = new Set(data.apps.map((a) => a.posting.id));
  const open = data.postings.filter((p) => p.open && selected.includes(CATEGORY[p.workCategoryCode - 1]));
  const toggle = (c: string, on: boolean) => setSelected(c === "전체" ? (on ? CATEGORY : []) : on ? [...new Set([...selected, c])] : selected.filter((x) => x !== c));

  const openDetail = (id: number) =>
    say(api<{ posting: Posting }>("GET", `/postings/${id}`).then(({ posting }) => setDetail({ posting, hash: keccak256(new TextEncoder().encode(posting.termsJson!)) })));
  const apply = async (id: number) => {
    setBusy(true);
    try {
      await api("POST", `/postings/${id}/applications`, {});
      setDetail(null);
      await data.reload();
      setMsg("지원했습니다. 사업주의 채용 제안을 기다립니다.");
    } catch (e) {
      setMsg(`실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const ext = data.summary?.external;
  const months = validMonths(ext); // a revoked credential has no valid months
  const shownCats = months ? [0, 1, 2, 3, 4].sort((a, b) => months[b] - months[a]).slice(0, 3) : [0, 2, 1];
  const sbtLabel = !data.summary ? "조회 중" : ext?.state === "ACTIVE" ? `유효 · 버전 ${"version" in ext ? ext.version : ""}` : ext?.state === "REVOKED" ? "철회됨" : ext?.state === "NONE" ? "없음" : "조회 실패";
  const doc = detail?.posting.termsJson ? parseCanonicalTerms(detail.posting.termsJson) : null;
  const q = detail ? data.eligibility[detail.posting.id] : undefined;

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle sub="경력이 확인된 사람에게, 비어 있는 근무 시간을." title="지금 바로 일할 수 있는 자리" />
      <div className="banner">
        <div>
          <span className="label">경력증명 (SBT)</span>
          <strong>{sbtLabel}</strong>
        </div>
        {shownCats.map((i) => (
          <div key={i}>
            <span className="label">{CATEGORY[i]}</span>
            <strong>{months ? `${months[i]}개월` : "-"}</strong>
          </div>
        ))}
        <div>
          <span className="label">SlotIn 정산 완료 거래</span>
          <strong>{data.summary ? `${data.summary.internal.recognizedTotal}건` : "-"}</strong>
        </div>
        <button type="button" className="btn" onClick={() => navigate("/career")}>
          경력 자세히
        </button>
      </div>

      <div className="filters" role="group" aria-label="업종 선택">
        {["전체", ...CATEGORY].map((c) => {
          const on = c === "전체" ? selected.length === CATEGORY.length : selected.includes(c);
          return (
            <label key={c} className={`filter ${on ? "checked" : ""}`}>
              <input
                type="checkbox"
                checked={on}
                ref={(el) => {
                  if (el && c === "전체") el.indeterminate = selected.length > 0 && selected.length < CATEGORY.length;
                }}
                onChange={(e) => toggle(c, e.target.checked)}
              />
              {c}
            </label>
          );
        })}
      </div>

      <div className="layout">
        <div className="stack">
          {data.error && <div className="notice error">{data.error}</div>}
          {!data.loaded && <Card><Empty>공고를 불러오는 중…</Empty></Card>}
          {data.loaded && open.length === 0 && <Card><Empty>조건에 맞는 모집 중 공고가 없습니다.</Empty></Card>}
          {open.map((p) => {
            const qual = data.eligibility[p.id];
            const ok = qual?.verdict === "QUALIFIED";
            const urgent = urgentLabel(p.workStart);
            const isApplied = applied.has(p.id);
            return (
              <Card key={p.id}>
                <div className="job">
                  <div className="job-main">
                    <div className="left">
                      <span className="muted">{CATEGORY[p.workCategoryCode - 1]}</span>
                      {urgent && <Tag tone="warn">{urgent}</Tag>}
                    </div>
                    <h3>{p.title}</h3>
                    <p className="muted">
                      {p.workplaceName} · {p.workLocation}
                    </p>
                    <div className="time">
                      <ClockIcon />
                      <span>{workRange(p.workStart, p.workEnd)}</span>
                    </div>
                    <JudgeLine q={qual} condition={conditionShort(p.conditions, p.workCategoryCode)} />
                  </div>
                  <div className="pay">
                    <div className="amount">
                      {slotAmount(p.wage)} <small>SLOT</small>
                    </div>
                    <p className="muted small">급여 예치 완료</p>
                    <button type="button" className="btn primary wide" disabled={isApplied || !ok} onClick={() => openDetail(p.id)}>
                      {isApplied ? "지원 완료" : ok ? "지원하기" : "지원 불가"}
                    </button>
                    <button type="button" className="link plain small" onClick={() => openDetail(p.id)}>
                      근무 조건 보기
                    </button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
        <div className="stack">
          <WorkerTodo apps={data.apps} consent={consent} />
          <GasCard />
        </div>
      </div>

      <Modal open={detail !== null} title={detail?.posting.title ?? ""} onClose={() => setDetail(null)} wide>
        {detail && doc && (
          <div className="stack">
            <div>
              <Detail label="사업장">{doc.workplaceName}</Detail>
              <Detail label="근무 위치">{doc.workLocation}</Detail>
              <Detail label="근무 시간">{workRange(doc.workStart, doc.workEnd)}</Detail>
              <Detail label="급여">{slotAmount(doc.wage)} SLOT</Detail>
              <Detail label="휴게 시간">{doc.breakMinutes === undefined ? "미지정" : doc.breakMinutes === "0" ? "없음" : `${doc.breakMinutes}분`}</Detail>
              <Detail label="담당 업무">{doc.duties ?? "미지정"}</Detail>
              <Detail label="지원 조건">{conditionShort(detail.posting.conditions, detail.posting.workCategoryCode)}</Detail>
            </div>
            {q && <QualificationView q={q} />}
            {detail.posting.integrity && (
              <p className={`small ${detail.posting.integrity.ok ? "ok" : "fail"}`}>{detail.posting.integrity.ok ? "✓ 온체인 일자리와 근무 조건이 일치합니다" : `✕ 불일치: ${detail.posting.integrity.problems.join(", ")}`}</p>
            )}
            <details>
              <summary>근무 조건 해시</summary>
              <p className="mono gap-top">{detail.hash}</p>
              <p className="muted small">채용 제안을 받으면 이 원문과 온체인 값을 브라우저에서 다시 대조한 뒤 수락할 수 있습니다.</p>
            </details>
            {detail.posting.employerUserId !== null && (
              <div className="soft">
                <EmployerHistoryPanel userId={detail.posting.employerUserId} />
              </div>
            )}
            <div className="row">
              <button type="button" className="btn" onClick={() => setDetail(null)}>
                닫기
              </button>
              {detail.posting.open && !applied.has(detail.posting.id) && q?.verdict === "QUALIFIED" && (
                <button type="button" className="btn primary" disabled={busy} onClick={() => apply(detail.posting.id)}>
                  지원 확정
                </button>
              )}
            </div>
          </div>
        )}
      </Modal>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
