/**
 * Employer "새 공고 등록": draft (terms fixed by the backend) -> wage approve + createJob (deposit) -> activation.
 * The work category is the workplace's approved category. Every posting requires a valid (ACTIVE) career
 * credential; on top of it the employer sets the category months and SlotIn settled-trade count (AND / OR,
 * 0 = no condition). Recent work dates are never a condition.
 */
import { parseUnits } from "ethers";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { useEmployerData } from "../components/employer.tsx";
import { conditionShort } from "../components/QualificationView.tsx";
import { GasCard } from "../components/RelayLimits.tsx";
import { Card, Detail, PageTitle, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api } from "../lib/api.ts";
import { type CreateJobCall, DepositError, depositPosting, revokeApproval } from "../lib/deposit.ts";
import { workRange } from "../lib/format.ts";
import { CATEGORY, type Posting } from "../lib/jobs.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const dateInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeInput = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** start / end as unix seconds; an end at or before the start is on the next day (e.g. 22:00 – 06:00) */
function toUnix(date: string, start: string, end: string): [number, number] | null {
  if (!date || !start || !end) return null;
  const s = new Date(`${date}T${start}`);
  const e = new Date(`${date}T${end}`);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
  if (e <= s) e.setDate(e.getDate() + 1);
  return [Math.floor(s.getTime() / 1000), Math.floor(e.getTime() / 1000)];
}

export function EmployerPostingNew() {
  const { user } = useSession();
  const navigate = useNavigate();
  const data = useEmployerData();
  // demo default: start in about 10 minutes, end 5 minutes later (apply, offer and accept before the start)
  const [form, setForm] = useState(() => {
    const s = new Date(Date.now() + 10 * 60000);
    const e = new Date(Date.now() + 15 * 60000);
    return { workplaceId: 0, title: "", wage: "100", date: dateInput(s), start: timeInput(s), end: timeInput(e), externalMonthsMin: "0", slotinCountMin: "0", combine: "AND" as "AND" | "OR", duties: "", breakMinutes: "" };
  });
  const [busy, setBusy] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<string | null>(null);
  const [msg, setMsg] = useMessage();
  const approved = data.workplaces.filter((w) => w.approved);
  const waiting = data.workplaces.filter((w) => !w.approved && w.pending).length;
  useEffect(() => {
    if (form.workplaceId === 0 && approved.length > 0) setForm((f) => ({ ...f, workplaceId: approved[0].id }));
  }, [approved.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;
  const linked = user.walletAddress ?? "";
  const wp = approved.find((w) => w.id === form.workplaceId)?.approved ?? null;
  const times = toUnix(form.date, form.start, form.end);
  const conditions = { externalMonthsMin: Number(form.externalMonthsMin) || 0, slotinCountMin: Number(form.slotinCountMin) || 0, combine: form.combine };
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const submit = async () => {
    setBusy(true);
    try {
      if (!times) throw new Error("근무 날짜와 시간을 입력하세요");
      if (form.title.trim() === "") throw new Error("공고 제목을 입력하세요");
      const body = {
        workplaceId: form.workplaceId,
        title: form.title,
        wage: parseUnits(form.wage, 18).toString(),
        workStart: times[0],
        workEnd: times[1],
        externalMonthsMin: conditions.externalMonthsMin,
        slotinCountMin: conditions.slotinCountMin,
        combine: form.combine,
        ...(form.duties.trim() ? { duties: form.duties } : {}),
        ...(form.breakMinutes.trim() ? { breakMinutes: Number(form.breakMinutes) } : {}),
      };
      const d = await api<{ posting: Posting; createJob: CreateJobCall }>("POST", "/postings", body);
      await depositPosting(linked, d.posting.id, d.createJob, setMsg);
      navigate("/employer/jobs?tab=모집 중");
    } catch (e) {
      // sent but not confirmed yet: not a failure — the jobs screen keeps checking the draft (never re-sent)
      if (e instanceof DepositError && e.stage === "pending") {
        navigate("/employer/jobs?tab=예치 미완료", { state: { notice: e.message } });
        return;
      }
      if (e instanceof DepositError && e.stage === "createJob") setPendingApproval(e.escrow);
      setMsg(`실패: ${(e as Error).message}${e instanceof DepositError ? " (공고·채용·거래의 '예치 미완료'에서 이어서 진행할 수 있습니다)" : ""}`);
    } finally {
      setBusy(false);
    }
  };
  const cancelApproval = async () => {
    setBusy(true);
    try {
      await revokeApproval(linked, pendingApproval!, setMsg);
      setPendingApproval(null);
      setMsg("예치 승인을 취소했습니다.");
    } catch (e) {
      setMsg(`실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle sub="필요한 근무 시간과 지원 자격을 설정하세요." title="새 공고 등록" />
      {pendingApproval && (
        <div className="notice warn row">
          <span>공고 등록이 실패해 예치 승인만 남아 있습니다.</span>
          <button type="button" className="btn small" disabled={busy} onClick={cancelApproval}>
            승인 취소
          </button>
        </div>
      )}
      {data.loaded && approved.length === 0 ? (
        <Card>
          <p>승인된 사업장이 없습니다. 사업장 심사가 승인되면 공고를 등록할 수 있습니다.</p>
          <Link className="btn primary gap-top" to="/employer/workplaces">
            내 사업장
          </Link>
        </Card>
      ) : (
        <div className="layout">
          <div className="stack">
            <Card title="기본 정보">
              <label className="field">
                공고 제목
                <input value={form.title} onChange={set("title")} maxLength={100} placeholder="예: 저녁 마감 바리스타" />
              </label>
              <div className="grid2">
                <label className="field">
                  사업장
                  <select value={form.workplaceId} onChange={(e) => setForm({ ...form, workplaceId: Number(e.target.value) })}>
                    {approved.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.approved!.name}
                      </option>
                    ))}
                  </select>
                  {waiting > 0 && (
                    <span className="hint">
                      승인 대기 {waiting}곳 미표시 · <Link to="/employer/workplaces">사업장 관리</Link>
                    </span>
                  )}
                </label>
                <label className="field">
                  업종
                  <input readOnly value={wp ? CATEGORY[wp.workCategoryCode - 1] : ""} />
                  <span className="hint">사업장의 승인 업종으로 정해집니다.</span>
                </label>
              </div>
            </Card>
            <Card title="근무 조건">
              <div className="grid2">
                <label className="field">
                  근무 날짜
                  <input type="date" value={form.date} onChange={set("date")} />
                </label>
                <label className="field">
                  약정 급여 (SLOT)
                  <input type="number" min="0" step="any" value={form.wage} onChange={set("wage")} />
                </label>
                <label className="field">
                  시작 시간
                  <input type="time" value={form.start} onChange={set("start")} />
                </label>
                <label className="field">
                  종료 시간
                  <input type="time" value={form.end} onChange={set("end")} />
                  <span className="hint">시작보다 이르면 다음 날로 계산합니다.</span>
                </label>
                <label className="field">
                  휴게 시간 (분, 선택)
                  <input type="number" min="0" value={form.breakMinutes} onChange={set("breakMinutes")} />
                </label>
              </div>
              <label className="field">
                상세 업무 (선택)
                <textarea rows={3} value={form.duties} onChange={set("duties")} />
              </label>
            </Card>
            <Card title="지원 자격">
              <p className="muted small">모든 공고는 유효한 경력증명이 기본 자격입니다. 0은 조건 없음입니다.</p>
              <div className="grid2 gap-top">
                <label className="field">
                  업종 경력증명 (개월 이상)
                  <input type="number" min="0" max="600" value={form.externalMonthsMin} onChange={set("externalMonthsMin")} />
                </label>
                <label className="field">
                  업종 SlotIn 정산 완료 거래 (건 이상)
                  <input type="number" min="0" max="100" value={form.slotinCountMin} onChange={set("slotinCountMin")} />
                </label>
              </div>
              {conditions.externalMonthsMin > 0 && conditions.slotinCountMin > 0 && (
                <label className="field">
                  두 조건의 결합
                  <select value={form.combine} onChange={(e) => setForm({ ...form, combine: e.target.value as "AND" | "OR" })}>
                    <option value="AND">모두 충족</option>
                    <option value="OR">하나 이상 충족</option>
                  </select>
                </label>
              )}
            </Card>
          </div>
          <div className="stack">
            <Card title="공고 등록 요약">
              <div className="inner">
                <p className="muted small">공고 미리보기</p>
                <h3>{form.title || "공고 제목"}</h3>
                <p>{wp?.name ?? "-"}</p>
                <p className="small">{times ? workRange(times[0], times[1]) : "-"}</p>
              </div>
              <hr className="rule" />
              <Detail label="지원 자격">{wp ? conditionShort(conditions, wp.workCategoryCode) : "-"}</Detail>
              <Detail label="가스비">SlotIn 대납</Detail>
              <hr className="rule" />
              <p className="muted">예치할 급여</p>
              <div className="amount">
                {form.wage || 0} <small>SLOT</small>
              </div>
              <button type="button" className="btn primary wide" disabled={busy || !wp} onClick={submit}>
                급여 예치 및 공고 등록
              </button>
              <button type="button" className="btn wide" onClick={() => navigate("/employer/jobs")}>
                취소
              </button>
              <p className="muted small gap-top">승인과 예치 트랜잭션 서명이 이어서 요청됩니다.</p>
            </Card>
            <GasCard />
          </div>
        </div>
      )}
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
