/**
 * Employer trade screen (MVP M4, DECISIONS.md §15.9): posting draft -> token approve + createJob (wage
 * deposit) -> activation -> applicants with their CareerSBT qualification -> re-check right before the offer
 * -> hireWorker -> approveCompletion after work end. Every transaction is gas-sponsored (relayTx: EIP-712
 * signature of the linked wallet, SlotIn's relayer pays; DECISIONS.md §16 F). Work-history (SlotIn count /
 * recent work) conditions are not used yet (C).
 */
import { formatUnits, keccak256, parseUnits } from "ethers";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { JobPanel } from "../components/JobPanel.tsx";
import { Link } from "react-router";
import { EmployerHistoryPanel, WorkerHistoryPanel } from "../components/History.tsx";
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { faucetBlockedReason, RelayLimitsPanel, useRelayLimits } from "../components/RelayLimits.tsx";
import { faucetOffered } from "../lib/relay-state.ts";
import { api, appConfig } from "../lib/api.ts";
import { CATEGORY, conditionText, escrowIface, fmtTime, JOB_STATUS, type Posting, type Qualification, tokenIface } from "../lib/jobs.ts";
import { QualificationView } from "../components/QualificationView.tsx";
import { relayTx } from "../lib/relay.ts";
import { browserProvider } from "../lib/wallet.ts";

interface Workplace {
  id: number;
  status: string;
  approved: { name: string; workCategoryCode: number } | null;
}
interface Applicant {
  id: number;
  workerId: number;
  wallet: string | null;
  appliedAt: string;
  qualification: Qualification;
  offered: boolean;
}

const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function EmployerJobs() {
  const { user } = useSession();
  const [workplaces, setWorkplaces] = useState<Workplace[]>([]);
  const [postings, setPostings] = useState<Posting[]>([]);
  const [applicants, setApplicants] = useState<Record<number, { list: Applicant[]; offeredNonApplicant: boolean }>>({});
  const [balance, setBalance] = useState("");
  const [form, setForm] = useState({ workplaceId: 0, title: "", wage: "100", start: localInput(new Date(Date.now() + 10 * 60000)), end: localInput(new Date(Date.now() + 15 * 60000)), externalMonthsMin: "0", slotinCountMin: "0", combine: "AND" as "AND" | "OR", duties: "", breakMinutes: "" });
  const [msg, setMsg] = useState("");
  const relayLimits = useRelayLimits();
  const [hashInput, setHashInput] = useState<Record<number, string>>({});
  const [pendingApproval, setPendingApproval] = useState<string | null>(null);
  const [historyOf, setHistoryOf] = useState<number | null>(null);

  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));
  async function refresh() {
    const w = (await api<{ workplaces: Workplace[] }>("GET", "/workplaces")).workplaces;
    setWorkplaces(w);
    setForm((f) => (f.workplaceId === 0 && w.some((x) => x.approved) ? { ...f, workplaceId: w.find((x) => x.approved)!.id } : f));
    const list = (await api<{ postings: Posting[] }>("GET", "/employer/postings")).postings;
    setPostings(list);
    // applicants (with their current qualification and offer state) are reloaded together with the
    // postings after every action, so offer / re-offer buttons always follow the on-chain state
    const loaded = await Promise.all(
      list.filter((p) => p.chainJobId).map(async (p) => [p.id, await api<{ applications: Applicant[]; offeredNonApplicant: boolean }>("GET", `/postings/${p.id}/applications`)] as const),
    );
    setApplicants(Object.fromEntries(loaded.map(([id, r]) => [id, { list: r.applications, offeredNonApplicant: r.offeredNonApplicant }])));
    if (user?.walletAddress && window.ethereum) {
      const cfg = await appConfig();
      const raw = await browserProvider().call({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("balanceOf", [user.walletAddress]) });
      setBalance(formatUnits(BigInt(raw), 18));
    }
  }
  useEffect(() => {
    if (user?.role === "EMPLOYER") refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "EMPLOYER") return <section>사업주 계정으로 로그인하세요.</section>;
  const linked = user.walletAddress ?? "";

  /**
   * Deposit of a draft (A6): approve only what is missing (allowance check, no unlimited approval) ->
   * createJob -> activation. When createJob fails after the approval, the approval can be withdrawn (approve 0).
   */
  async function deposit(postingId: number, c: { escrow: string; wage: string; workStart: string; workEnd: string; workCategoryCode: number; termsHash: string }) {
    const cfg = await appConfig();
    const tokenAddr = cfg.contracts.MockToken.address;
    const allowance = BigInt(await browserProvider().call({ to: tokenAddr, data: tokenIface.encodeFunctionData("allowance", [linked, c.escrow]) }));
    if (allowance < BigInt(c.wage)) {
      setMsg("1/2 급여 예치 승인(approve, 이번 급여만큼): MetaMask에서 서명하세요 (가스비는 SlotIn 부담)");
      await relayTx({ to: tokenAddr, data: tokenIface.encodeFunctionData("approve", [c.escrow, c.wage]), fn: "MockToken.approve", label: "급여 예치 승인", linked }, setMsg);
    }
    setMsg("2/2 공고 등록·급여 예치(createJob): MetaMask에서 서명하세요");
    let tx;
    try {
      tx = await relayTx({ to: c.escrow, data: escrowIface.encodeFunctionData("createJob", [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash]), fn: "JobEscrow.createJob", label: "공고 등록·급여 예치", linked }, setMsg);
    } catch (e) {
      setPendingApproval(c.escrow);
      throw new Error(`${(e as Error).message} — 초안은 남아 있습니다. "예치 다시 시도"로 재시도하거나, 승인을 취소(approve 0)할 수 있습니다.`);
    }
    try {
      await api("POST", `/postings/${postingId}/activate`, { txHash: tx.hash });
    } catch (e) {
      setHashInput((h) => ({ ...h, [postingId]: tx.hash }));
      throw new Error(`예치는 완료됐지만 활성화에 실패했습니다: ${(e as Error).message}. 잠시 후 "트랜잭션 해시로 활성화"를 누르세요 (${tx.hash}).`);
    }
  }

  /** draft -> deposit -> activation */
  const create = () =>
    say(
      (async () => {
        const body = {
          workplaceId: form.workplaceId,
          title: form.title,
          wage: parseUnits(form.wage, 18).toString(),
          workStart: Math.floor(new Date(form.start).getTime() / 1000),
          workEnd: Math.floor(new Date(form.end).getTime() / 1000),
          externalMonthsMin: Number(form.externalMonthsMin),
          slotinCountMin: Number(form.slotinCountMin),
          combine: form.combine,
          ...(form.duties.trim() ? { duties: form.duties } : {}),
          ...(form.breakMinutes.trim() ? { breakMinutes: Number(form.breakMinutes) } : {}),
        };
        const d = await api<{ posting: Posting; createJob: { escrow: string; wage: string; workStart: string; workEnd: string; workCategoryCode: number; termsHash: string } }>("POST", "/postings", body);
        await refresh();
        await deposit(d.posting.id, d.createJob);
        await refresh();
      })(),
      "공고를 등록하고 활성화했습니다.",
    );

  /** retry the deposit of a draft from its stored terms (values recomputed here from the canonical text) */
  const retryDeposit = (p: Posting) =>
    say(
      (async () => {
        const { posting } = await api<{ posting: Posting }>("GET", `/postings/${p.id}`);
        const doc = parseCanonicalTerms(posting.termsJson!);
        await deposit(p.id, { escrow: doc.escrow, wage: doc.wage, workStart: doc.workStart, workEnd: doc.workEnd, workCategoryCode: Number(doc.workCategoryCode), termsHash: keccak256(new TextEncoder().encode(posting.termsJson!)) });
        await refresh();
      })(),
      "예치하고 활성화했습니다.",
    );
  const activate = (p: Posting) => say(api("POST", `/postings/${p.id}/activate`, { txHash: (hashInput[p.id] ?? "").trim() }).then(refresh), "활성화했습니다.");
  const revokeApproval = () =>
    say(
      (async () => {
        const cfg = await appConfig();
        await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("approve", [pendingApproval, 0]), fn: "MockToken.approve", label: "예치 승인 취소", linked }, setMsg);
        setPendingApproval(null);
        await refresh();
      })(),
      "예치 승인을 취소했습니다 (approve 0).",
    );
  const faucet = () =>
    say(
      (async () => {
        const cfg = await appConfig();
        await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("faucet", []), fn: "MockToken.faucet", label: "테스트 토큰 받기", linked }, setMsg);
        await refresh();
      })(),
      "테스트 토큰 1000 SLOT을 받았습니다.",
    );
  const hire = (p: Posting, a: Applicant) =>
    say(
      (async () => {
        // re-verified on-chain right before the offer
        const check = await api<{ hireWorker: { escrow: string; jobId: string; worker: string } }>("POST", `/postings/${p.id}/hire-check`, { workerId: a.workerId });
        await relayTx({ to: check.hireWorker.escrow, data: escrowIface.encodeFunctionData("hireWorker", [check.hireWorker.jobId, check.hireWorker.worker]), fn: "JobEscrow.hireWorker", label: "채용 제안", linked }, setMsg);
        await refresh();
      })(),
      "채용 제안을 보냈습니다. 근로자의 수락을 기다립니다.",
    );
  const approvedWorkplaces = workplaces.filter((w) => w.approved);
  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <section>
        <h2>공고 작성</h2>
        <span style={{ float: "right" }}>
          {faucetOffered(user?.role) && (
            <>
              <button onClick={faucet} disabled={faucetBlockedReason(relayLimits) !== null} title={faucetBlockedReason(relayLimits) ?? ""}>
                테스트 토큰 받기
              </button>
              {faucetBlockedReason(relayLimits) && <span className="muted"> {faucetBlockedReason(relayLimits)}</span>}
            </>
          )}
        </span>
        <RelayLimitsPanel limits={relayLimits} />
        {pendingApproval && (
          <p className="fail">
            createJob이 실패해 예치 승인만 남아 있습니다. <button onClick={revokeApproval}>승인 취소 (approve 0)</button>
          </p>
        )}
        <p className="muted">테스트 토큰 잔액: {balance || "-"} SLOT · 근무 분야는 사업장의 승인 업종으로 고정됩니다. 모든 공고는 유효(ACTIVE) 경력증명(SBT)이 기본 자격이며, 그 위에 업종 경력증명 개월 수와 업종 SlotIn 정산 완료 거래 횟수 조건을 AND/OR로 정합니다(0 = 조건 없음). 최근 근무 기간은 조건으로 쓰지 않습니다.</p>
        {approvedWorkplaces.length === 0 ? (
          <p className="fail">승인된 사업장이 없습니다.</p>
        ) : (
          <>
            <label>사업장</label>
            <select value={form.workplaceId} onChange={(e) => setForm({ ...form, workplaceId: Number(e.target.value) })}>
              {approvedWorkplaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.approved!.name} ({CATEGORY[w.approved!.workCategoryCode - 1]})
                </option>
              ))}
            </select>
            <label>공고 제목</label>
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <label>급여 (SLOT)</label>
            <input value={form.wage} onChange={(e) => setForm({ ...form, wage: e.target.value })} />
            <label>근무 시작 / 종료 (시연: 시작 약 10분 뒤, 종료 약 15분 뒤 — 지원·채용 제안·수락은 시작 전에 끝내야 합니다)</label>
            <input type="datetime-local" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} />
            <input type="datetime-local" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} />
            <label>지원 조건 ① 외부 인증 경력: 이 업종의 경력증명 인정 개월 수 이상 (0 = 조건 없음, 최대 600)</label>
            <input value={form.externalMonthsMin} onChange={(e) => setForm({ ...form, externalMonthsMin: e.target.value })} />
            <label>지원 조건 ② 내부 거래 경력: 이 업종의 SlotIn 정산 완료 거래 횟수 이상 (0 = 조건 없음, 최대 100)</label>
            <input value={form.slotinCountMin} onChange={(e) => setForm({ ...form, slotinCountMin: e.target.value })} />
            <label>①·② 결합 (두 조건을 모두 1 이상으로 정했을 때만 의미)</label>
            <select value={form.combine} onChange={(e) => setForm({ ...form, combine: e.target.value as "AND" | "OR" })}>
              <option value="AND">AND — 모두 충족</option>
              <option value="OR">OR — 하나 이상 충족</option>
            </select>
            <p className="muted">조건: {conditionText({ externalMonthsMin: Number(form.externalMonthsMin) || 0, slotinCountMin: Number(form.slotinCountMin) || 0, combine: form.combine })}</p>
            <label>휴게 시간(분, 선택) / 담당 업무(선택)</label>
            <input value={form.breakMinutes} onChange={(e) => setForm({ ...form, breakMinutes: e.target.value })} />
            <input value={form.duties} onChange={(e) => setForm({ ...form, duties: e.target.value })} />
            <button onClick={create}>공고 등록 (승인 + 예치 트랜잭션 2건)</button>
          </>
        )}
      </section>

      <section>
        <EmployerHistoryPanel userId={user.id} title="내 거래 이력" lazy={false} />
      </section>

      <section>
        <h2>내 공고</h2>
        <button onClick={() => say(refresh())}>새로고침</button>
        {postings.map((p) => (
          <div key={p.id} style={{ borderTop: "1px solid #dde1e8", marginTop: 8, paddingTop: 8 }}>
            <strong>
              #{p.id} {p.title}
            </strong>{" "}
            · {p.chainJobId ? `Job #${p.chainJobId} · ${JOB_STATUS[p.job?.status ?? ""] ?? p.job?.status}` : "초안 (미활성)"}
            {p.integrity && !p.integrity.ok && <span className="fail"> · 근무 조건 무결성 실패 ({p.integrity.problems.join(", ")})</span>}
            <div className="muted">
              {formatUnits(BigInt(p.wage), 18)} SLOT · {fmtTime(p.workStart)} ~ {fmtTime(p.workEnd)} · {CATEGORY[p.workCategoryCode - 1]} · {conditionText(p.conditions)}
            </div>
            {!p.chainJobId && (
              <div>
                <button onClick={() => retryDeposit(p)}>예치 다시 시도 (approve + createJob)</button>
                <input placeholder="createJob 트랜잭션 해시 (0x…)" value={hashInput[p.id] ?? ""} onChange={(e) => setHashInput({ ...hashInput, [p.id]: e.target.value })} />
                <button disabled={!(hashInput[p.id] ?? "").trim()} onClick={() => activate(p)}>
                  트랜잭션 해시로 활성화
                </button>
              </div>
            )}
            {p.chainJobId && (
              <div>
                <Link to={`/trades/${p.chainJobId}`}>거래 상세·확인서</Link>
              </div>
            )}
            {p.chainJobId && <JobPanel key={`${p.chainJobId}-${p.job?.status}-${p.job?.offerNonce}`} jobId={p.chainJobId} linked={linked} onChange={refresh} />}
            {applicants[p.id] && (
              <ul>
                <li className="muted">
                  지원자 {applicants[p.id].list.length}명{p.open ? " — 채용 제안(철회 후 재제안 포함)은 아래 지원자에서 보냅니다" : p.job?.status === "OFFERED" ? " — 제안 중에는 다른 제안을 보낼 수 없습니다(먼저 제안 철회)" : ""}
                </li>
                {applicants[p.id].offeredNonApplicant && <li className="fail">지원자가 아닌 주소에 채용 제안이 되어 있습니다.</li>}
                {applicants[p.id].list.length === 0 && <li className="muted">지원자가 없습니다.</li>}
                {applicants[p.id].list.map((a) => (
                  <li key={a.id}>
                    근로자 {a.workerId} · {a.wallet} ·{" "}
                    <QualificationView q={a.qualification} />
                    {a.offered && <span> · {p.job?.status === "OFFERED" ? "채용 제안 중" : p.job?.status === "HIRED" ? "채용 확정" : "채용 진행"}</span>}
                    <button onClick={() => setHistoryOf(historyOf === a.id ? null : a.id)}>SlotIn 거래 이력</button>
                    {historyOf === a.id && <WorkerHistoryPanel userId={a.workerId} title={`근로자 ${a.workerId}의 SlotIn 거래 이력(집계)`} />}
                    {p.open && a.qualification.eligible && <button onClick={() => hire(p, a)}>채용 제안</button>}
                    {p.open && !a.qualification.eligible && <span className="muted"> · {a.qualification.verdict === "UNVERIFIABLE" ? "검증 불가로 제안 불가" : "조건 미충족으로 제안 불가"}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
