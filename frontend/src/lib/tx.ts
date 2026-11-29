/**
 * Direct transactions from MetaMask: admin transactions only (grant / revoke employer, CareerSBT issue /
 * update / revoke — the contracts refuse them through the forwarder). Worker and employer transactions are
 * gas-sponsored through lib/relay.ts relayTx (DECISIONS.md §9-9, §16 F).
 */
import type { JsonRpcSigner, TransactionReceipt } from "ethers";
import { contractErrorMessage } from "./contract-errors.ts";
import { walletMismatchMessage } from "./wallet.ts";

export interface TxRequest {
  /** contract address */
  to: string;
  /** ABI-encoded call data (Interface.encodeFunctionData) */
  data: string;
  /** what the user is doing, shown in the UI (e.g. "채용 제안 수락") */
  label: string;
  /** wallet linked to the signed-in account: the transaction is refused before MetaMask if it differs */
  expectedFrom?: string | null;
}

export interface TxResult {
  hash: string;
  receipt: TransactionReceipt;
}

export class TxError extends Error {
  constructor(
    message: string,
    readonly hash?: string,
    /** backend error code when SlotIn refused the request (nothing was sent) */
    readonly code?: string,
  ) {
    super(message);
    this.name = "TxError";
  }
}

export async function sendTx(signer: JsonRpcSigner, req: TxRequest): Promise<TxResult> {
  let hash: string | undefined;
  if (req.expectedFrom) {
    const mismatch = walletMismatchMessage(await signer.getAddress(), req.expectedFrom);
    if (mismatch) throw new TxError(`${req.label}: ${mismatch}`);
  }
  try {
    const tx = await signer.sendTransaction({ to: req.to, data: req.data });
    hash = tx.hash;
    const receipt = await tx.wait();
    if (receipt === null || receipt.status !== 1) throw new TxError(`${req.label}: 트랜잭션이 실패했습니다`, hash);
    return { hash, receipt };
  } catch (e) {
    if (e instanceof TxError) throw e;
    const code = (e as { code?: string }).code;
    if (code === "ACTION_REJECTED") throw new TxError(`${req.label}: MetaMask에서 거부되었습니다`, hash);
    const known = contractErrorMessage(e);
    if (known) throw new TxError(`${req.label}: ${known}`, hash);
    if (code === "INSUFFICIENT_FUNDS") throw new TxError(`${req.label}: 가스비(ETH)가 부족합니다`, hash);
    if (code === "NETWORK_ERROR") throw new TxError(`${req.label}: 네트워크에 연결할 수 없습니다. MetaMask 네트워크를 확인하세요`, hash);
    throw new TxError(`${req.label}: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`, hash);
  }
}
