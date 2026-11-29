/**
 * Wage deposit of a posting draft (A6; DECISIONS.md §15.19): SLOT balance check -> approve only what is missing
 * (allowance check, no unlimited approval) -> createJob -> activation. Every transaction is gas-sponsored.
 *
 * One deposit per draft: a retry first asks the backend to recover the draft (POST /postings/:id/recover finds
 * its job on chain and links it) and sends a new createJob only when the backend answers NOT_DEPOSITED; the
 * backend refuses a second createJob of a draft on its own as well. A deposit that is not confirmed yet is
 * "확정 대기", not a failure: activation is re-checked every 5 s for up to 2 minutes, then the automatic check
 * stops (nothing is re-sent) and the draft is recovered again when the screen is opened or reloaded.
 *
 * DepositError.stage says where it stopped so the screen can offer the right next step:
 *   "balance"  not enough SLOT (nothing signed)         "createJob" createJob refused (an approval may remain)
 *   "pending"  sent, not confirmed / not known yet       "expired"  the work start passed (chain time)
 *   "blocked"  the draft's jobs cannot be activated or an earlier outcome is unknown (new posting needed)
 */
import { keccak256 } from "ethers";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { api, appConfig } from "./api.ts";
import { escrowIface, type Posting, tokenIface } from "./jobs.ts";
import { relayTx, TxPendingError } from "./relay.ts";
import type { TxError } from "./tx.ts";
import { browserProvider } from "./wallet.ts";
import { slotAmount } from "./format.ts";

export interface CreateJobCall {
  escrow: string;
  wage: string;
  workStart: string;
  workEnd: string;
  workCategoryCode: number;
  termsHash: string;
}

export type DepositStage = "balance" | "createJob" | "pending" | "expired" | "blocked";

export class DepositError extends Error {
  constructor(
    message: string,
    readonly stage: DepositStage,
    readonly escrow: string,
    readonly txHash?: string,
  ) {
    super(message);
  }
}

export type RecoverState = "ACTIVE" | "PENDING" | "NOT_DEPOSITED" | "EXPIRED" | "BLOCKED" | "UNRESOLVED";
export interface Recovery {
  state: RecoverState;
  jobId: string | null;
  others: { jobId: string; status: string; txHash: string }[];
  pending: { relayId: number; txHash: string | null; reason: string } | null;
  confirmations: { have: number; need: number } | null;
  reason: string;
}

export const recoverPosting = (postingId: number) => api<{ recovery: Recovery; posting: Posting }>("POST", `/postings/${postingId}/recover`, {});

/** Korean text of a recovery state (shown on the draft card). */
export function recoveryText(r: Recovery): string {
  switch (r.state) {
    case "ACTIVE":
      return `활성화됨 (Job #${r.jobId})${r.others.length > 0 ? ` · 같은 초안의 다른 온체인 공고 ${r.others.length}건은 '연결되지 않은 온체인 공고'에서 예치금을 돌려받을 수 있습니다` : ""}`;
    case "PENDING":
      return r.confirmations ? `확정 대기 (${r.confirmations.have}/${r.confirmations.need} 블록)` : `확정 대기 (${r.pending ? `대납 요청 #${r.pending.relayId}` : "처리 중"})`;
    case "NOT_DEPOSITED":
      return "예치 전 (예치를 진행할 수 있습니다)";
    case "EXPIRED":
      return r.others.length > 0 ? "근무 시작 시각이 지나 활성화하지 않습니다. 예치금은 '연결되지 않은 온체인 공고'에서 돌려받으세요." : "근무 시작 시각이 지나 예치할 수 없습니다. 새 공고로 등록하세요.";
    case "BLOCKED":
      return "이 초안의 온체인 공고를 활성화할 수 없습니다(상태·조건 불일치). 예치금은 '연결되지 않은 온체인 공고'에서 돌려받고 새 공고로 등록하세요.";
    case "UNRESOLVED":
      return `이전 예치 요청(#${r.pending?.relayId ?? "?"})의 결과를 확인할 수 없습니다. 이 요청이 이미 실행돼 급여가 예치됐을 수 있으므로 이 초안으로는 다시 예치하지 않습니다. 새 공고를 등록하기 전에 헤더의 SLOT 잔액과 '연결되지 않은 온체인 공고'를 확인하세요. 나중에 예치가 확인되면 "예치 상태 확인"으로 이 초안을 활성화하거나(근무 시작 전), 예치금을 돌려받을 수 있습니다.`;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const ACTIVATION_POLL_MS = 5_000;
export const ACTIVATION_WAIT_MS = 120_000;

/**
 * Re-checks the draft until it is active (or no longer pending): every 5 s, at most 2 minutes. Returns the last
 * recovery; a PENDING result after the time limit only stops the automatic check (it is not a failure).
 */
export async function waitActivation(postingId: number, onProgress: (r: Recovery) => void, opts: { intervalMs?: number; maxMs?: number; now?: () => number } = {}): Promise<Recovery> {
  const now = opts.now ?? Date.now;
  const end = now() + (opts.maxMs ?? ACTIVATION_WAIT_MS);
  for (;;) {
    const { recovery } = await recoverPosting(postingId);
    onProgress(recovery);
    if (recovery.state !== "PENDING" || now() >= end) return recovery;
    await sleep(opts.intervalMs ?? ACTIVATION_POLL_MS);
  }
}

/** Throws the DepositError of a recovery that is not ACTIVE (after waiting). */
function requireActive(r: Recovery, escrow: string): void {
  if (r.state === "ACTIVE") return;
  if (r.state === "PENDING") throw new DepositError(`예치 거래가 아직 확정되지 않았습니다(${recoveryText(r)}). 자동 확인을 멈췄습니다. 실패가 아니며 다시 예치하지 마세요. 화면을 새로고침하면 다시 확인합니다.`, "pending", escrow, r.pending?.txHash ?? undefined);
  if (r.state === "EXPIRED") throw new DepositError(recoveryText(r), "expired", escrow);
  throw new DepositError(recoveryText(r), "blocked", escrow);
}

async function tokenRead(data: string): Promise<bigint> {
  const cfg = await appConfig();
  return BigInt(await browserProvider().call({ to: cfg.contracts.MockToken.address, data }));
}

export async function depositPosting(linked: string, postingId: number, c: CreateJobCall, onProgress: (m: string) => void): Promise<Recovery> {
  const cfg = await appConfig();
  const tokenAddr = cfg.contracts.MockToken.address;
  // balance first: nothing is signed or sponsored when the deposit cannot succeed (the backend checks it too)
  const balance = await tokenRead(tokenIface.encodeFunctionData("balanceOf", [linked]));
  if (balance < BigInt(c.wage)) {
    throw new DepositError(`SLOT 잔액이 부족합니다(필요 ${slotAmount(c.wage)} SLOT, 보유 ${slotAmount(balance)} SLOT). 상단 계정 메뉴의 '테스트 토큰 받기'로 SLOT을 받은 뒤 "예치 다시 시도"를 누르세요. 승인·예치 요청은 보내지 않았습니다.`, "balance", c.escrow);
  }
  const allowance = await tokenRead(tokenIface.encodeFunctionData("allowance", [linked, c.escrow]));
  if (allowance < BigInt(c.wage)) {
    onProgress("1/2 급여 예치 승인: MetaMask에서 서명하세요 (가스비는 SlotIn 부담)");
    let approved;
    try {
      approved = await relayTx({ to: tokenAddr, data: tokenIface.encodeFunctionData("approve", [c.escrow, c.wage]), fn: "MockToken.approve", label: "급여 예치 승인", linked }, onProgress);
    } catch (e) {
      if (e instanceof TxPendingError) throw new DepositError(`${e.message} 승인 결과가 확인되면 "예치 다시 시도"로 이어서 진행하세요.`, "createJob", c.escrow);
      throw new DepositError((e as Error).message, "createJob", c.escrow);
    }
    if (!approved.synced) {
      throw new DepositError("급여 예치 승인은 완료됐지만 지갑(MetaMask)이 아직 그 블록을 반영하지 않아 공고 등록 서명을 요청하지 않았습니다. 잠시 후 \"예치 다시 시도\"를 누르세요(승인은 다시 하지 않습니다).", "createJob", c.escrow);
    }
  }
  onProgress("2/2 공고 등록·급여 예치: MetaMask에서 서명하세요");
  let tx;
  try {
    tx = await relayTx({ to: c.escrow, data: escrowIface.encodeFunctionData("createJob", [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash]), fn: "JobEscrow.createJob", label: "공고 등록·급여 예치", linked }, onProgress);
  } catch (e) {
    // sent or possibly sent: never sent again from here; the draft is recovered from the chain later
    if (e instanceof TxPendingError) throw new DepositError(`${e.message} 공고·채용·거래의 '예치 미완료'에서 자동으로 이어서 확인합니다.`, "pending", c.escrow, e.hash);
    const code = (e as TxError).code;
    if (code === "DRAFT_ALREADY_DEPOSITED" || code === "DEPOSIT_PENDING") throw new DepositError(`${(e as Error).message} 다시 예치하지 않습니다. '예치 미완료'에서 기존 예치를 확인합니다.`, "pending", c.escrow);
    if (code === "INSUFFICIENT_BALANCE") throw new DepositError((e as Error).message, "balance", c.escrow);
    if (code === "DRAFT_EXPIRED") throw new DepositError((e as Error).message, "expired", c.escrow);
    if (code === "DEPOSIT_UNRESOLVED") throw new DepositError((e as Error).message, "blocked", c.escrow);
    throw new DepositError(`${(e as Error).message} — 초안은 남아 있습니다. "예치 다시 시도"로 재시도하거나 승인을 취소할 수 있습니다.`, "createJob", c.escrow);
  }
  onProgress(`예치 완료(tx ${tx.hash.slice(0, 10)}…). 블록 확정을 기다리는 중…`);
  const r = await waitActivation(postingId, (x) => onProgress(`예치 완료 · ${recoveryText(x)}`));
  requireActive(r, c.escrow);
  return r;
}

/**
 * Retry of a draft: recover first (the deposit may already exist, even without a known transaction hash),
 * deposit only when the backend says NOT_DEPOSITED.
 */
export async function retryDeposit(linked: string, p: Posting, onProgress: (m: string) => void): Promise<Recovery> {
  onProgress("이 초안의 기존 예치를 블록체인에서 확인하는 중…");
  const { recovery, posting } = await recoverPosting(p.id);
  const doc = parseCanonicalTerms(posting.termsJson!);
  if (recovery.state === "PENDING") {
    const r = await waitActivation(p.id, (x) => onProgress(recoveryText(x)));
    requireActive(r, doc.escrow);
    return r;
  }
  if (recovery.state !== "NOT_DEPOSITED") {
    requireActive(recovery, doc.escrow);
    return recovery;
  }
  return depositPosting(linked, p.id, { escrow: doc.escrow, wage: doc.wage, workStart: doc.workStart, workEnd: doc.workEnd, workCategoryCode: Number(doc.workCategoryCode), termsHash: keccak256(new TextEncoder().encode(posting.termsJson!)) }, onProgress);
}

/** Withdraw a leftover approval (approve 0) after a failed createJob. Allowed whatever the balance. */
export async function revokeApproval(linked: string, escrow: string, onProgress: (m: string) => void): Promise<void> {
  const cfg = await appConfig();
  await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("approve", [escrow, 0]), fn: "MockToken.approve", label: "예치 승인 취소", linked }, onProgress);
}
