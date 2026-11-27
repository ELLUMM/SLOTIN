/**
 * Who asked for a relayed JobEscrow action (DECISIONS.md §9-9 "증빙과 Blockchain Read", IMPLEMENTATION_PLAN B5).
 * Source-only: the caller decodes the transaction and recovers EIP-712 signers (ethers) and passes them in.
 *
 * Follows the deployed OpenZeppelin 5.6.1 ERC2771Forwarder (unmodified; runtime bytecode checked at startup):
 *   - execute(request): reverts unless the request is valid (trusted target, deadline >= block.timestamp,
 *     signature of `from` at nonces(from)) and the call succeeds -> a mined transaction holds exactly one
 *     ExecutedForwardRequest(signer, nonce, true).
 *   - executeBatch(requests, refundReceiver): callable by anyone. refundReceiver == 0 (atomic): an invalid request
 *     reverts the whole batch; otherwise invalid requests are skipped silently (no event, no nonce used). A
 *     valid request whose call fails still uses its nonce and emits ExecutedForwardRequest(signer, nonce, false);
 *     its logs are reverted. Requests may come from several signers, several from the same signer (consecutive
 *     nonces), and may target other contracts.
 *   - the inner call's logs come before its own ExecutedForwardRequest, so a JobEscrow log belongs to the
 *     first ExecutedForwardRequest after it in the same transaction.
 *
 * The matching replays the forwarder's validation in order and must reproduce the transaction's
 * ExecutedForwardRequest events exactly (signer, nonce, order); any difference (e.g. a nested forwarder call)
 * means the correspondence is unknown and no requester is named — the escrow event's own actor field is still
 * what the contract recorded.
 */
import { sameAddress } from "./events.js";

export interface SignedForwardRequest {
  from: string;
  to: string;
  value: bigint;
  gas: bigint;
  deadline: bigint;
  data: string;
  signature: string;
}

export interface ExecutedEvent {
  logIndex: number;
  signer: string;
  nonce: bigint;
  success: boolean;
}

export interface ForwarderCall {
  kind: "execute" | "executeBatch";
  requests: SignedForwardRequest[];
  /** executeBatch with refundReceiver == 0 (and execute): an invalid request reverts the transaction */
  atomic: boolean;
}

export interface MatchContext {
  /** timestamp of the transaction's block */
  blockTimestamp: bigint;
  /** target.isTrustedForwarder(forwarder) for every requested target */
  isTrusted(target: string): boolean;
  /** EIP-712 signer of `request` at `nonce` with the forwarder's domain; null when the signature does not parse */
  recover(request: SignedForwardRequest, nonce: bigint): string | null;
}

export interface RequestMatch {
  /** position in the transaction's request list */
  index: number;
  request: SignedForwardRequest;
  event: ExecutedEvent;
}

export type MatchResult = { ok: true; matches: RequestMatch[] } | { ok: false; reason: string };

/** Pairs each ExecutedForwardRequest of a forwarder transaction with the request that produced it. */
export function matchForwardedRequests(call: ForwarderCall, events: readonly ExecutedEvent[], ctx: MatchContext): MatchResult {
  const sorted = [...events].sort((a, b) => a.logIndex - b.logIndex);
  if (call.kind === "execute" && call.requests.length !== 1) return { ok: false, reason: "execute 입력 형식이 올바르지 않음" };
  // a signer's nonce when the transaction started = the nonce of its first event (nonces only move with an event)
  const nonce = new Map<string, bigint>();
  for (const e of sorted) if (!nonce.has(e.signer.toLowerCase())) nonce.set(e.signer.toLowerCase(), e.nonce);
  const predicted: { index: number; signer: string; nonce: bigint }[] = [];
  for (const [index, r] of call.requests.entries()) {
    const key = r.from.toLowerCase();
    const current = nonce.get(key);
    const valid = current !== undefined && ctx.isTrusted(r.to) && r.deadline >= ctx.blockTimestamp && sameAddress(ctx.recover(r, current), r.from);
    if (!valid) {
      if (call.atomic) return { ok: false, reason: `요청 ${index + 1}이 실행 당시 유효하지 않은데 거래가 성공함` };
      continue; // skipped by the forwarder: no event, no nonce
    }
    predicted.push({ index, signer: r.from, nonce: current });
    nonce.set(key, current + 1n);
  }
  if (predicted.length !== sorted.length) return { ok: false, reason: `실행 기록 ${sorted.length}건과 유효 요청 ${predicted.length}건이 다름` };
  const matches: RequestMatch[] = [];
  for (const [i, p] of predicted.entries()) {
    const e = sorted[i]!;
    if (!sameAddress(e.signer, p.signer) || e.nonce !== p.nonce) return { ok: false, reason: `실행 기록 ${i + 1}의 서명자·nonce가 요청과 다름` };
    if (call.kind === "execute" && !e.success) return { ok: false, reason: "execute 실행 실패 기록" };
    matches.push({ index: p.index, request: call.requests[p.index]!, event: e });
  }
  return { ok: true, matches };
}

/** Evidence of one escrow event: how its transaction reached JobEscrow and who asked for it. */
export interface ActionEvidence {
  /** DIRECT = the transaction called JobEscrow; FORWARDER = a forwarder execute / executeBatch; OTHER = anything else */
  route: "DIRECT" | "FORWARDER" | "OTHER";
  /** forwarder function used */
  forwarderCall: "execute" | "executeBatch" | null;
  /** transaction sender (the relayer when relayed) — never used as the actor */
  submitter: string;
  /** confirmed requester: the direct caller, or the EIP-712 signer of the matched request; null when not confirmed */
  requester: string | null;
  /** the requester = the escrow event's actor, confirmed from public data */
  verified: boolean;
  /** why the requester could not be confirmed */
  reason: string | null;
  /** relayed only: forwarder nonce of the request, its position in the transaction, the signed call */
  forwarderNonce: string | null;
  requestIndex: number | null;
  signedCall: string | null;
}

/**
 * Evidence of an escrow log at `logIndex` in a forwarder transaction, from the matching result. The request must
 * target JobEscrow, have succeeded, and its signer (recovered at the event's nonce) = request.from = event signer =
 * the escrow event's actor.
 */
export function forwardedEvidence(
  logIndex: number,
  actor: string,
  escrow: string,
  submitter: string,
  call: ForwarderCall,
  result: MatchResult,
  ctx: Pick<MatchContext, "recover">,
  describe: (request: SignedForwardRequest) => string | null,
): ActionEvidence {
  const base = { route: "FORWARDER" as const, forwarderCall: call.kind, submitter, requester: null, verified: false, forwarderNonce: null, requestIndex: null, signedCall: null };
  if (!result.ok) return { ...base, reason: result.reason };
  // matches are in log order: the first execution record after the escrow log closes the request that emitted it
  const m = result.matches.find((x) => x.event.logIndex > logIndex);
  if (m === undefined) return { ...base, reason: "이벤트에 대응하는 실행 기록이 없음" };
  const info = { forwarderNonce: m.event.nonce.toString(), requestIndex: m.index, signedCall: describe(m.request) };
  if (!m.event.success) return { ...base, ...info, reason: "실패한 요청 구간의 이벤트" };
  if (!sameAddress(m.request.to, escrow)) return { ...base, ...info, reason: "요청 대상이 JobEscrow가 아님" };
  const signer = ctx.recover(m.request, m.event.nonce);
  if (!sameAddress(signer, m.request.from) || !sameAddress(m.event.signer, m.request.from)) return { ...base, ...info, reason: "서명자 복구 결과가 요청과 다름" };
  if (!sameAddress(actor, m.request.from)) return { ...base, ...info, reason: "서명자와 이벤트 행위자가 다름" };
  return { ...base, ...info, requester: m.request.from, verified: true, reason: null };
}

/** Evidence of an escrow log in a transaction that called JobEscrow directly (the sender is the caller). */
export function directEvidence(actor: string, submitter: string): ActionEvidence {
  const ok = sameAddress(actor, submitter);
  return { route: "DIRECT", forwarderCall: null, submitter, requester: ok ? submitter : null, verified: ok, reason: ok ? null : "직접 호출자와 이벤트 행위자가 다름", forwarderNonce: null, requestIndex: null, signedCall: null };
}

/** Evidence of an escrow log reached through another contract: the requester cannot be confirmed. */
export function otherEvidence(submitter: string): ActionEvidence {
  return { route: "OTHER", forwarderCall: null, submitter, requester: null, verified: false, reason: "JobEscrow 또는 Forwarder를 직접 호출한 거래가 아님", forwarderNonce: null, requestIndex: null, signedCall: null };
}
