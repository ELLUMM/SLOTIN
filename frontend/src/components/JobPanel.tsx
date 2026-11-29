/**
 * On-chain trade panel of one job (IMPLEMENTATION_PLAN 14단계, DECISIONS.md §3–§7). State, times and pending
 * cancellation / settlement are read from JobEscrow through MetaMask's provider (not from SlotIn); the buttons
 * are exactly the actions shared/jobs/actions.ts allows now. Nonces are read again right before each call.
 * "Now" is the latest block time of SlotIn's backend node (GET /health, lib/chain-clock.ts) — the node that
 * checks and simulates the sponsored request — not the browser clock. Without a fresh chain time only the
 * actions without a time condition are shown. Pre-start actions stay available until the chain time reaches
 * workStart; within 30 s of it a warning says the transaction may be mined after the start and be refused.
 * Every action is gas-sponsored (relayTx: EIP-712 signature, SlotIn's relayer pays; no ETH needed).
 * Worker acceptance (A5): the browser checks the terms text against the chain (hash + values) and the accept
 * button stays disabled unless every check passes.
 */
import { Contract, formatUnits, keccak256 } from "ethers";
import { useEffect, useState } from "react";
import { ACTION_LABEL, actionsWithoutTime, availableActions, BEFORE_START_ACTIONS, type JobAction, type JobReads, type JobStatusName, OUTCOME_LABEL, type Outcome, ZERO_ADDRESS } from "../../../shared/jobs/actions.ts";
import { INTEGRITY_FIELD_LABEL, termsIntegrityProblems } from "../../../shared/terms/integrity.ts";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { appConfig } from "../lib/api.ts";
import { closeToBoundary, readChainClock } from "../lib/chain-clock.ts";
import { CATEGORY, COMPLETION_LABEL, escrowIface, fmtTime, JOB_STATUS } from "../lib/jobs.ts";
import { relayTx, TxPendingError } from "../lib/relay.ts";
import { browserProvider } from "../lib/wallet.ts";
import { Tag } from "./ui.tsx";

const STATUS: JobStatusName[] = ["NONE", "FUNDED", "OFFERED", "HIRED", "DISPUTED", "PAID", "CANCELLED", "REFUNDED"];
const OUTCOMES: (Outcome | "NONE")[] = ["NONE", "PAY_WORKER", "REFUND_EMPLOYER"];

interface Extra {
  completionType: number;
  wage: bigint;
  workCategoryCode: number;
  termsHash: string;
}

export async function readJob(jobId: string): Promise<{ reads: JobReads; extra: Extra; escrow: string; chainId: number; clockOk: boolean }> {
  const cfg = await appConfig();
  const escrow = cfg.contracts.JobEscrow.address;
  const c = new Contract(escrow, escrowIface, browserProvider());
  const [j, deadline, pending, s, clock] = await Promise.all([
    c.getFunction("getJob")(jobId),
    c.getFunction("paymentDeadline")(jobId),
    c.getFunction("pendingCancellationRequester")(jobId),
    c.getFunction("pendingSettlement")(jobId),
    readChainClock().catch(() => null), // the backend's chain time (null: unknown -> no time-dependent buttons)
  ]);
  return {
    reads: {
      job: { status: STATUS[Number(j.status)], employer: j.employer, worker: j.worker, workStart: j.workStart, workEnd: j.workEnd, offerNonce: Number(j.offerNonce), cancelRequester: j.cancelRequester, cancelNonce: j.cancelNonce },
      now: clock?.time ?? 0n,
      deadline,
      pendingCancellationRequester: pending,
      pendingSettlement: { proposer: s[0], nonce: s[1], outcome: OUTCOMES[Number(s[2])] },
    },
    extra: { completionType: Number(j.completionType), wage: j.wage, workCategoryCode: Number(j.workCategoryCode), termsHash: j.termsHash },
    escrow,
    chainId: cfg.chainId,
    clockOk: clock !== null,
  };
}

const actionsOf = (d: { reads: JobReads; clockOk: boolean }, me: string) => (d.clockOk ? availableActions(d.reads, me) : actionsWithoutTime(d.reads, me));

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;
const keyOf = (a: JobAction) => `${a.name}:${a.args.join(",")}`;

export function JobPanel({ jobId, linked, termsJson, onChange }: { jobId: string; linked: string; termsJson?: string; onChange?: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof readJob>> | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const reload = () => readJob(jobId).then(setData, (e: Error) => setMsg(`상태 조회 실패: ${e.message}`));
  useEffect(() => {
    reload();
    // re-read the chain periodically: on Sepolia new blocks arrive every ~12 s, so time-dependent buttons
    // follow block.timestamp; on the local node blocks are only mined with transactions (see the hint below)
    const timer = setInterval(reload, 15_000);
    return () => clearInterval(timer);
  }, [jobId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (data === null) return <p className="muted">온체인 상태 조회 중… {msg}</p>;

  const { reads, extra } = data;
  const job = reads.job;
  const actions = actionsOf(data, linked);
  // warning only (never blocking): a pre-start action close to workStart may be mined after it
  const nearStart = data.clockOk && actions.some((a) => BEFORE_START_ACTIONS.includes(a.name)) ? closeToBoundary(job.workStart) : null;
  const role = same(linked, job.employer) ? "사업주" : same(linked, job.worker) ? "근로자" : "제3자";

  // A5: integrity of the terms the worker is about to accept, computed here
  const doc = termsJson ? parseCanonicalTerms(termsJson) : null;
  const problems = termsJson ? termsIntegrityProblems(termsJson, { employer: job.employer, wage: extra.wage, workStart: job.workStart, workEnd: job.workEnd, workCategoryCode: extra.workCategoryCode, termsHash: extra.termsHash }, { chainId: data.chainId, escrow: data.escrow }, keccak256, doc!) : null;
  const acceptBlocked = problems === null || problems.length > 0;

  const run = async (a: JobAction) => {
    setBusy(true);
    setMsg("");
    try {
      // fresh read right before the call: the action must still be available, with the current nonces
      const fresh = await readJob(jobId);
      if (!fresh.clockOk && !actionsOf(fresh, linked).some((x) => x.name === a.name)) throw new Error("체인 시각을 확인하지 못해 진행하지 않았습니다. 잠시 후 다시 시도하세요.");
      const now = actionsOf(fresh, linked).find((x) => x.name === a.name && (a.name !== "proposeSettlement" || x.args[0] === a.args[0]));
      if (now === undefined) throw new Error("상태가 바뀌어 이 작업을 할 수 없습니다. 화면을 새로고침했습니다.");
      const conv = (x: unknown) => (x === "PAY_WORKER" ? 1 : x === "REFUND_EMPLOYER" ? 2 : x);
      let args: unknown[] = [jobId, ...now.args.map(conv)];
      if (now.name === "acceptHire") {
        if (!termsJson) throw new Error("근무 조건 원문이 없습니다");
        const p = termsIntegrityProblems(termsJson, { employer: fresh.reads.job.employer, wage: fresh.extra.wage, workStart: fresh.reads.job.workStart, workEnd: fresh.reads.job.workEnd, workCategoryCode: fresh.extra.workCategoryCode, termsHash: fresh.extra.termsHash }, { chainId: fresh.chainId, escrow: fresh.escrow }, keccak256);
        if (p.length > 0) throw new Error(`근무 조건이 온체인 값과 다릅니다: ${p.map((x) => INTEGRITY_FIELD_LABEL[x]).join(", ")}`);
        args = [jobId, now.args[0], keccak256(new TextEncoder().encode(termsJson))]; // the hash computed here
      }
      const label = now.name === "proposeSettlement" || now.name === "agreeSettlement" ? `${ACTION_LABEL[now.name]} (${OUTCOME_LABEL[now.args.at(-1) as Outcome]})` : ACTION_LABEL[now.name];
      // gas-sponsored: the linked wallet signs, SlotIn's relayer submits (DECISIONS.md §16 F)
      await relayTx({ to: fresh.escrow, data: escrowIface.encodeFunctionData(now.name, args), fn: `JobEscrow.${now.name}`, label, linked }, setMsg);
      setMsg(`${label} 완료`);
      onChange?.();
    } catch (e) {
      if (e instanceof TxPendingError) setMsg(`확인 중: ${e.message}`);
      else {
        const late = BEFORE_START_ACTIONS.includes(a.name) && closeToBoundary(job.workStart) !== null ? " 근무 시작 직전에 보낸 요청은 블록에 담길 때 근무 시작 시각이 지나 컨트랙트가 거부할 수 있습니다(예치금은 그대로입니다)." : "";
        setMsg(`실패: ${(e as Error).message}${late}`);
      }
    } finally {
      setBusy(false);
      reload();
    }
  };

  const s = reads.pendingSettlement;
  const wall = BigInt(Math.floor(Date.now() / 1000));
  // a time boundary passed on the wall clock but the chain has no newer block yet (local node without
  // transactions): the contract judges by the next block's timestamp, so the button appears with the next block
  const waitingBlock = data.clockOk && [job.workStart, job.workEnd, reads.deadline].some((t) => reads.now < t && wall >= t) && ["FUNDED", "OFFERED", "HIRED"].includes(job.status);
  return (
    <div className="jobpanel">
      <div className="row">
        <div className="left">
          <Tag tone={job.status === "PAID" ? "ok" : job.status === "DISPUTED" || job.status === "OFFERED" ? "warn" : job.status === "CANCELLED" || job.status === "REFUNDED" ? "gray" : "blue"}>{JOB_STATUS[job.status] ?? job.status}</Tag>
          {extra.completionType > 0 && <span className="muted small">{COMPLETION_LABEL[extra.completionType]}</span>}
        </div>
        <span className="muted small">
          Job #{jobId} · 내 역할 {role}
        </span>
      </div>
      <p className="muted small gap-top">
        급여 {formatUnits(extra.wage, 18)} SLOT · {CATEGORY[extra.workCategoryCode - 1]} · 근무 {fmtTime(job.workStart.toString())} ~ {fmtTime(job.workEnd.toString())} · 지급 기한 {fmtTime(reads.deadline.toString())}
        {job.worker !== ZERO_ADDRESS && ` · 근로자 ${short(job.worker)}`}
        {job.status === "OFFERED" && ` · 제안 #${job.offerNonce}`}
      </p>
      {reads.pendingCancellationRequester !== ZERO_ADDRESS && <p className="gap-top">상호 취소 요청 중: {same(reads.pendingCancellationRequester, linked) ? "내가 요청 (상대방 응답 대기)" : "상대방이 요청 (동의 또는 거절)"}</p>}
      {s.outcome !== "NONE" && (
        <p className="gap-top">
          정산안: {OUTCOME_LABEL[s.outcome]} · {same(s.proposer, linked) ? "내가 제안 (상대방 응답 대기)" : "상대방 제안"}
        </p>
      )}
      {job.status === "DISPUTED" && s.outcome === "NONE" && <p className="muted gap-top">분쟁 중: 양측이 같은 정산안에 합의해야 예치금이 지급 또는 반환됩니다.</p>}

      {termsJson && job.status === "OFFERED" && same(linked, job.worker) && (
        <div className="gap-top">
          <b>근무 조건 확인</b> <span className="muted small">이 브라우저에서 온체인 값과 대조</span>
          <ul className="checks-list">
            {Object.keys(INTEGRITY_FIELD_LABEL).map((f) => (
              <li key={f} className={problems!.includes(f) ? "fail" : "ok"}>
                {problems!.includes(f) ? "✕ 불일치" : "✓ 일치"} · {INTEGRITY_FIELD_LABEL[f]}
              </li>
            ))}
          </ul>
          {doc && (
            <p className="muted small">
              휴게 {doc.breakMinutes === undefined ? "미지정" : doc.breakMinutes === "0" ? "없음" : `${doc.breakMinutes}분`} · 담당 업무 {doc.duties ?? "미지정"}
            </p>
          )}
        </div>
      )}

      <div className="actions gap-top">
        {actions.map((a) => (
          <button key={keyOf(a)} type="button" className={`btn small ${a.name === "acceptHire" || a.name === "approveCompletion" || a.name === "agreeSettlement" || a.name === "agreeCancellation" ? "primary" : ""}`} disabled={busy || (a.name === "acceptHire" && acceptBlocked)} onClick={() => run(a)}>
            {ACTION_LABEL[a.name]}
            {a.name === "proposeSettlement" || a.name === "agreeSettlement" ? ` (${OUTCOME_LABEL[a.args.at(-1) as Outcome]})` : ""}
          </button>
        ))}
        {actions.length === 0 && <span className="muted small">지금 할 수 있는 작업이 없습니다.</span>}
        <button type="button" className="link plain small" disabled={busy} onClick={reload}>
          상태 새로고침
        </button>
      </div>
      {!data.clockOk && <p className="notice warn gap-top">체인 시각을 확인하지 못해 시간 조건이 있는 작업 버튼을 잠시 표시하지 않습니다. "상태 새로고침"으로 다시 확인하세요.</p>}
      {nearStart !== null && (
        <p className="notice warn gap-top" role="status">
          근무 시작까지 약 {nearStart}초 남았습니다. 지금 보내는 요청은 블록에 담기기 전에 근무 시작 시각이 지나면 거부될 수 있습니다(근무 시작 전까지는 그대로 진행할 수 있습니다).
        </p>
      )}
      {waitingBlock && <p className="muted small gap-top">근무 시작·종료 시각이 지났지만 체인의 최신 블록 시각({fmtTime(reads.now.toString())})은 아직 이전입니다. 새 블록이 생기면 해당 버튼이 표시됩니다(로컬 노드는 트랜잭션이 있을 때만 블록 생성).</p>}
      {job.status === "FUNDED" && same(linked, job.employer) && reads.now < job.workStart && <p className="muted small gap-top">채용 제안은 지원자 목록에서 보냅니다.</p>}
      {msg && <p className={`small gap-top ${msg.startsWith("실패") || msg.startsWith("상태 조회") ? "fail" : msg.startsWith("확인 중") ? "muted" : "ok"}`}>{msg}</p>}
    </div>
  );
}
