/**
 * Gas-sponsored user transactions (DECISIONS.md §9-9, §16 F). Every worker / employer transaction goes
 * through here: the user signs an EIP-712 ForwardRequest in MetaMask (no ETH needed), SlotIn's relayer
 * submits it with the trusted forwarder and pays the gas. There is no direct-send button for users; admin
 * transactions (grant / revoke employer, CareerSBT issue / update / revoke) stay direct (lib/tx.ts sendTx).
 *
 * The request is signed for the current forwarder nonce; its deadline is max(latest block time, now) + the
 * configured validity (10 min) — a local node may not have mined for minutes, and the forwarder judges the
 * deadline by the next block's time (DECISIONS.md §16 F). The backend checks it (allow-list, limits,
 * simulation) before sending; a refused request is never sent. An unclear outcome is polled, never re-sent.
 * After success the wallet's provider is given time to see the receipt's block before the screen refreshes;
 * a refresh delay is reported as such, never as a failure.
 *
 * Unclear outcomes are TxPendingError, not failures (DECISIONS.md §15.19): no answer to POST /relay (network,
 * gateway timeout), a lost session or connection while polling, or a request still unfinished after the
 * polling time. The request may still execute: the screen says so, nothing is re-sent automatically, and the
 * request (GET /relay/requests) and the chain state are checked again after a reload or a new login.
 */
import { Contract } from "ethers";
import { api, ApiError, appConfig } from "./api.ts";
import { timeBoundaryHint } from "./contract-errors.ts";
import { TxError } from "./tx.ts";
import { browserProvider, connectLinkedWallet } from "./wallet.ts";
import { AccountScopedCache, NonceFloor, nonceKey, signatureDeadline, waitForBlock, waitForNonce } from "./relay-state.ts";

const FORWARD_REQUEST_TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
};

export interface RelayView {
  id: number;
  function: string;
  status: "RECEIVED" | "SUBMITTED" | "SUCCEEDED" | "FAILED" | "REJECTED" | "UNKNOWN";
  txHash: string | null;
  blockNumber: number | null;
  gasUsed: string | null;
  gasCostWei: string | null;
  failureReason: string | null;
  attemptCount: number;
  requestedAt: string;
  /** forwarder nonce the request was signed with */
  forwarderNonce: string;
}

export interface RelayLimits {
  usage: {
    general: number;
    generalLimit: number;
    generalRemaining: number;
    generalNextAt: string | null;
    faucet: number;
    /** null: not limited (employers) */
    faucetLimit: number | null;
    faucetAvailable: boolean;
    faucetNextAt: string | null;
  };
  gasCaps: Record<string, { gasCap: string; kind: string; role: string; label: string }>;
  signatureTtlSeconds: number;
}

/** Per-account cache of the caller's limits (reset on logout / account or wallet switch). */
export const limitsStore = new AccountScopedCache<RelayLimits>();

/** Lowest forwarder nonce the next signature may use, per wallet / chain / Forwarder (see NonceFloor). */
export const nonceFloor = new NonceFloor();

/** Fired after a sponsored transaction succeeded and the wallet's provider has seen its block (balances may have changed). */
export const CHAIN_UPDATED_EVENT = "slotin:chain-updated";

export interface RelayTx {
  /** contract address */
  to: string;
  /** ABI-encoded call */
  data: string;
  /** allow-list key, e.g. "JobEscrow.acceptHire" (its gas cap is signed) */
  fn: string;
  /** shown to the user before signing and in messages */
  label: string;
  /** the signed-in account's linked wallet (the signer must be this wallet) */
  linked: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The outcome is not known yet (or the answer was lost): never treated as a failure and never re-sent. */
export class TxPendingError extends TxError {
  constructor(
    message: string,
    readonly relayId: number | null,
    hash?: string,
  ) {
    super(message, hash);
    this.name = "TxPendingError";
  }
}

/** failureReason prefix of a request whose nonce was used without a known transaction (backend policy.ts) */
const UNATTRIBUTED = "outcome unknown: the forwarder nonce was used";
/**
 * No definite answer: a network error, a proxy / gateway error page, or an internal server error (it may have
 * happened after sending). The request may be in progress. Coded refusals (e.g. 503 CHAIN_UNAVAILABLE before
 * sending) are definite: nothing was sent.
 */
const noAnswer = (e: unknown) => !(e instanceof ApiError) || (e.status >= 500 && (e.code === "HTTP_ERROR" || e.code === "INTERNAL_ERROR"));

/** Signs and relays one call; resolves with the transaction hash once it succeeded. */
export async function relayTx(req: RelayTx, onStatus?: (text: string) => void): Promise<{ hash: string; relay: RelayView; synced: boolean }> {
  const cfg = await appConfig();
  // always the signed-in account's own values (never a cached result of another account)
  const limits = await api<RelayLimits>("GET", "/relay/limits");
  const cap = limits.gasCaps[req.fn];
  if (cap === undefined) throw new TxError(`${req.label}: 대납 대상이 아닌 호출입니다`);
  let signature: string;
  let message: { from: string; to: string; value: bigint; gas: bigint; nonce: bigint; deadline: bigint; data: string };
  try {
    const signer = await connectLinkedWallet(req.linked, cfg.chainId);
    const provider = browserProvider();
    const forwarder = new Contract(cfg.contracts.Forwarder.address, ["function nonces(address owner) view returns (uint256)"], provider);
    const key = nonceKey(cfg.chainId, cfg.contracts.Forwarder.address, req.linked);
    const readNonce = () => forwarder.getFunction("nonces")(req.linked) as Promise<bigint>;
    let nonce = await readNonce();
    const floor = nonceFloor.floor(key);
    if (nonce < floor) {
      // the wallet's provider has not seen our previous sponsored transaction yet: wait for it, never sign a used nonce
      onStatus?.(`지갑이 이전 거래가 담긴 최신 블록을 반영하는 중입니다… ("${req.label}" 서명 전)`);
      const caught = await waitForNonce(readNonce, floor, { timeoutMs: 20_000, intervalMs: 1_000 });
      if (caught === null) throw new Error(`지갑(MetaMask)이 아직 최신 블록을 반영하지 않아 서명을 요청하지 않았습니다. 잠시 후 다시 시도하세요.`);
      nonce = caught;
    }
    const block = await provider.getBlock("latest");
    message = { from: await signer.getAddress(), to: req.to, value: 0n, gas: BigInt(cap.gasCap), nonce, deadline: signatureDeadline(block!.timestamp, Date.now(), cfg.signatureTtlSeconds), data: req.data };
    onStatus?.(`MetaMask에서 "${req.label}" 요청에 서명하세요. 가스비는 SlotIn이 냅니다(ETH 불필요).`);
    signature = await signer.signTypedData(cfg.forwarderDomain, FORWARD_REQUEST_TYPES, message);
  } catch (e) {
    if ((e as { code?: string }).code === "ACTION_REJECTED") throw new TxError(`${req.label}: MetaMask에서 서명을 거부했습니다`);
    throw new TxError(`${req.label}: ${(e as Error).message}`);
  }
  onStatus?.(`"${req.label}" 요청을 SlotIn이 확인하고 제출하는 중…`);
  let relay: RelayView;
  try {
    relay = (
      await api<{ relay: RelayView }>("POST", "/relay", {
        request: { from: message.from, to: message.to, value: "0", gas: message.gas.toString(), deadline: message.deadline.toString(), data: message.data, signature },
      })
    ).relay;
  } catch (e) {
    limitsStore.notify();
    if (noAnswer(e)) {
      throw new TxPendingError(`${req.label}: SlotIn의 응답을 받지 못했습니다(${(e as Error).message}). 요청이 접수되어 처리 중일 수 있으니 다시 보내지 마세요. 새로고침 후 상태를 확인하세요.`, null);
    }
    if (e instanceof ApiError && e.status === 401) throw new TxError(`${req.label}: 로그인이 만료되어 요청을 보내지 않았습니다. 다시 로그인한 뒤 진행하세요.`);
    if (e instanceof ApiError) {
      const hint = e.code === "RELAY_SIMULATION_FAILED" ? timeBoundaryHint(e.detail) : null;
      throw new TxError(`${req.label}: ${e.message}${e.code === "RELAY_SIMULATION_FAILED" ? ` (${e.detail})` : ""}${hint ? ` ${hint}` : ""}`, undefined, e.code);
    }
    throw new TxError(`${req.label}: ${(e as Error).message}`);
  }
  // an unclear outcome: poll the backend (it checks the receipt and the forwarder nonce; nothing is re-sent)
  const unfinished = (r: RelayView) => (r.status === "SUBMITTED" || r.status === "UNKNOWN" || r.status === "RECEIVED") && !r.failureReason?.startsWith(UNATTRIBUTED);
  for (let i = 0; i < 30 && unfinished(relay); i++) {
    await sleep(2000);
    try {
      relay = (await api<{ relay: RelayView }>("GET", `/relay/requests/${relay.id}`)).relay;
    } catch (e) {
      limitsStore.notify();
      const why = e instanceof ApiError && e.status === 401 ? "로그인이 만료되어" : "연결이 끊겨";
      throw new TxPendingError(`${req.label}: ${why} 결과를 확인하지 못했습니다(요청 #${relay.id}). 서버에서 계속 처리될 수 있으니 다시 보내지 마세요. 다시 로그인하거나 새로고침한 뒤 확인하세요.`, relay.id, relay.txHash ?? undefined);
    }
  }
  limitsStore.notify();
  if (relay.status === "SUCCEEDED") {
    nonceFloor.record(nonceKey(cfg.chainId, cfg.contracts.Forwarder.address, req.linked), relay.forwarderNonce ?? message.nonce);
    // let the wallet's provider catch up with the receipt's block before the screen reads the new state
    let synced = true;
    if (relay.blockNumber !== null) {
      onStatus?.(`"${req.label}" 완료. 최신 블록(#${relay.blockNumber}) 반영을 기다리는 중…`);
      synced = await waitForBlock(async () => browserProvider().getBlockNumber(), relay.blockNumber, { timeoutMs: 20_000, intervalMs: 1_000 });
      if (!synced) onStatus?.(`"${req.label}" 완료(tx ${relay.txHash}). 지갑의 블록 반영이 늦어 화면이 아직 이전 상태일 수 있습니다. 잠시 후 새로고침하세요(다시 보내지 마세요).`);
    }
    window.dispatchEvent(new Event(CHAIN_UPDATED_EVENT));
    return { hash: relay.txHash!, relay, synced };
  }
  if (relay.failureReason?.startsWith(UNATTRIBUTED)) {
    throw new TxError(`${req.label}: 요청 #${relay.id}의 결과를 확인할 수 없습니다(서명 nonce는 사용됨). 다시 보내기 전에 거래 상태를 확인하세요.`, relay.txHash ?? undefined);
  }
  if (unfinished(relay)) {
    throw new TxPendingError(`${req.label}: 결과를 아직 확인하지 못했습니다(요청 #${relay.id}, 확정 대기). 잠시 후 상태를 새로고침하세요. 자동으로 다시 보내지 않습니다.`, relay.id, relay.txHash ?? undefined);
  }
  const hint = timeBoundaryHint(relay.failureReason ?? "");
  throw new TxError(`${req.label}: 실패했습니다 (${relay.failureReason ?? relay.status})${hint ? ` ${hint}` : ""}`, relay.txHash ?? undefined);
}
