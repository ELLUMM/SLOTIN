/**
 * Wage deposit of a posting draft (A6), moved unchanged from the employer screen: approve only what is missing
 * (allowance check, no unlimited approval) -> createJob -> activation. Every transaction is gas-sponsored.
 * Failures say where they stopped so the screen can offer the right recovery:
 *   - "createJob": the approval may remain -> retry, or withdraw it with approve 0 (revokeApproval)
 *   - "activate":  the deposit succeeded but activation failed -> activate later with the transaction hash
 * A sponsored approval whose block the wallet has not seen yet stops the flow before the createJob signature
 * (relay.ts also refuses to sign a forwarder nonce below the last used one).
 */
import { keccak256 } from "ethers";
import { parseCanonicalTerms } from "../../../shared/terms/terms.ts";
import { api, appConfig } from "./api.ts";
import { escrowIface, type Posting, tokenIface } from "./jobs.ts";
import { relayTx } from "./relay.ts";
import { browserProvider } from "./wallet.ts";

export interface CreateJobCall {
  escrow: string;
  wage: string;
  workStart: string;
  workEnd: string;
  workCategoryCode: number;
  termsHash: string;
}

export class DepositError extends Error {
  constructor(
    message: string,
    readonly stage: "createJob" | "activate",
    readonly escrow: string,
    readonly txHash?: string,
  ) {
    super(message);
  }
}

export async function depositPosting(linked: string, postingId: number, c: CreateJobCall, onProgress: (m: string) => void): Promise<void> {
  const cfg = await appConfig();
  const tokenAddr = cfg.contracts.MockToken.address;
  const allowance = BigInt(await browserProvider().call({ to: tokenAddr, data: tokenIface.encodeFunctionData("allowance", [linked, c.escrow]) }));
  if (allowance < BigInt(c.wage)) {
    onProgress("1/2 급여 예치 승인: MetaMask에서 서명하세요 (가스비는 SlotIn 부담)");
    const approved = await relayTx({ to: tokenAddr, data: tokenIface.encodeFunctionData("approve", [c.escrow, c.wage]), fn: "MockToken.approve", label: "급여 예치 승인", linked }, onProgress);
    if (!approved.synced) {
      throw new DepositError("급여 예치 승인은 완료됐지만 지갑(MetaMask)이 아직 그 블록을 반영하지 않아 공고 등록 서명을 요청하지 않았습니다. 잠시 후 \"예치 다시 시도\"를 누르세요(승인은 다시 하지 않습니다).", "createJob", c.escrow);
    }
  }
  onProgress("2/2 공고 등록·급여 예치: MetaMask에서 서명하세요");
  let tx;
  try {
    tx = await relayTx({ to: c.escrow, data: escrowIface.encodeFunctionData("createJob", [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash]), fn: "JobEscrow.createJob", label: "공고 등록·급여 예치", linked }, onProgress);
  } catch (e) {
    throw new DepositError(`${(e as Error).message} — 초안은 남아 있습니다. "예치 다시 시도"로 재시도하거나 승인을 취소할 수 있습니다.`, "createJob", c.escrow);
  }
  try {
    await api("POST", `/postings/${postingId}/activate`, { txHash: tx.hash });
  } catch (e) {
    throw new DepositError(`예치는 완료됐지만 활성화에 실패했습니다: ${(e as Error).message}. 잠시 후 "트랜잭션 해시로 활성화"를 누르세요.`, "activate", c.escrow, tx.hash);
  }
}

/** Retry the deposit of a draft from its stored terms (values recomputed here from the canonical text). */
export async function retryDeposit(linked: string, p: Posting, onProgress: (m: string) => void): Promise<void> {
  const { posting } = await api<{ posting: Posting }>("GET", `/postings/${p.id}`);
  const doc = parseCanonicalTerms(posting.termsJson!);
  await depositPosting(linked, p.id, { escrow: doc.escrow, wage: doc.wage, workStart: doc.workStart, workEnd: doc.workEnd, workCategoryCode: Number(doc.workCategoryCode), termsHash: keccak256(new TextEncoder().encode(posting.termsJson!)) }, onProgress);
}

/** Withdraw a leftover approval (approve 0) after a failed createJob. */
export async function revokeApproval(linked: string, escrow: string, onProgress: (m: string) => void): Promise<void> {
  const cfg = await appConfig();
  await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("approve", [escrow, 0]), fn: "MockToken.approve", label: "예치 승인 취소", linked }, onProgress);
}
