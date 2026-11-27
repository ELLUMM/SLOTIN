/**
 * Requester vs. submitter of relayed escrow events (shared/history/forwarder.ts, IMPLEMENTATION_PLAN B5) with real
 * EIP-712 signatures, following OpenZeppelin 5.6.1 ERC2771Forwarder: execute, executeBatch skipping invalid
 * requests (bad signature, expired, already-used nonce), several requests of one signer, a request to another
 * contract, a failed call (success = false), a transaction whose events do not match its requests (nested call),
 * an atomic batch that could not have succeeded, and an actor that is not the signer. Unconfirmed = no requester.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type TypedDataDomain, Wallet } from "ethers";
import { directEvidence, type ExecutedEvent, type ForwarderCall, forwardedEvidence, matchForwardedRequests, otherEvidence, type SignedForwardRequest } from "../../shared/history/forwarder.ts";
import { FORWARD_REQUEST_TYPES, recoverSigner } from "../src/chain/relay.ts";

const ESCROW = Wallet.createRandom().address;
const TOKEN = Wallet.createRandom().address;
const UNTRUSTED = Wallet.createRandom().address;
const RELAYER = Wallet.createRandom().address;
const domain: TypedDataDomain = { name: "SlotInForwarder", version: "1", chainId: 31337, verifyingContract: Wallet.createRandom().address };
const otherDomain: TypedDataDomain = { ...domain, chainId: 11155111 };
const A = Wallet.createRandom();
const B = Wallet.createRandom();
const C = Wallet.createRandom();
const TS = 1_000_000n;

async function sign(key: Wallet | ReturnType<typeof Wallet.createRandom>, nonce: bigint, over: Partial<SignedForwardRequest> = {}, d = domain): Promise<SignedForwardRequest> {
  const r = { from: key.address, to: ESCROW, value: 0n, gas: 200_000n, deadline: TS + 600n, data: "0x12345678", ...over };
  const signature = over.signature ?? (await key.signTypedData(d, FORWARD_REQUEST_TYPES, { ...r, nonce }));
  return { ...r, signature };
}
const ctx = { blockTimestamp: TS, isTrusted: (to: string) => to !== UNTRUSTED, recover: (q: SignedForwardRequest, n: bigint) => recoverSigner(domain, q, n) };
const exec = (logIndex: number, signer: string, nonce: bigint, success = true): ExecutedEvent => ({ logIndex, signer, nonce, success });
const describeCall = () => "call()";

describe("forwarder request matching (OpenZeppelin 5.6.1 semantics)", () => {
  it("execute: the single request, signer recovered with the event's nonce and the forwarder domain", async () => {
    const req = await sign(A, 7n);
    const call: ForwarderCall = { kind: "execute", requests: [req], atomic: true };
    const r = matchForwardedRequests(call, [exec(5, A.address, 7n)], ctx);
    assert.ok(r.ok);
    const e = forwardedEvidence(3, A.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([e.route, e.forwarderCall, e.requester, e.submitter, e.verified, e.forwarderNonce, e.requestIndex], ["FORWARDER", "execute", A.address, RELAYER, true, "7", 0]);
    // a signature made for another domain (chain) or another nonce does not verify
    const wrongDomain = await sign(A, 7n, {}, otherDomain);
    assert.equal(matchForwardedRequests({ kind: "execute", requests: [wrongDomain], atomic: true }, [exec(5, A.address, 7n)], ctx).ok, false);
    const wrongNonce = await sign(A, 6n);
    assert.equal(matchForwardedRequests({ kind: "execute", requests: [wrongNonce], atomic: true }, [exec(5, A.address, 7n)], ctx).ok, false);
  });

  it("executeBatch (non-atomic, anyone can submit): skipped requests, same signer twice, other contract, failed call", async () => {
    const forged = { ...(await sign(C, 0n)), from: A.address }; // signed by C for A: invalid, skipped
    const expiredA = await sign(A, 5n, { deadline: TS - 1n, data: "0xaaaaaaaa" }); // valid signature, expired: skipped
    const a5 = await sign(A, 5n, { data: "0xbbbbbbbb" });
    const a6 = await sign(A, 6n, { data: "0xcccccccc" });
    const replayA5 = await sign(A, 5n, { data: "0xdddddddd" }); // nonce already used by then: skipped
    const b0 = await sign(B, 0n, { to: TOKEN });
    const b1 = await sign(B, 1n, { data: "0xeeeeeeee" }); // its call fails: success = false, nonce used
    const untrusted = await sign(C, 0n, { to: UNTRUSTED }); // target does not trust the forwarder: skipped
    const call: ForwarderCall = { kind: "executeBatch", requests: [forged, expiredA, a5, a6, replayA5, b0, b1, untrusted], atomic: false };
    // log order: escrow log 1, exec A5 (2), escrow log 3, exec A6 (4), token log 5, exec B0 (6), exec B1 failed (7)
    const events = [exec(2, A.address, 5n), exec(4, A.address, 6n), exec(6, B.address, 0n), exec(7, B.address, 1n, false)];
    const r = matchForwardedRequests(call, events, ctx);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.deepEqual(r.matches.map((m) => m.index), [2, 3, 5, 6]);
    const first = forwardedEvidence(1, A.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([first.requester, first.verified, first.requestIndex, first.forwarderNonce], [A.address, true, 2, "5"]);
    const second = forwardedEvidence(3, A.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([second.requester, second.requestIndex, second.forwarderNonce], [A.address, 3, "6"]);
    // an escrow log inside the token request's segment: the request did not target JobEscrow -> not confirmed
    const other = forwardedEvidence(5, B.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([other.requester, other.verified, other.reason], [null, false, "요청 대상이 JobEscrow가 아님"]);
    // the actor recorded by the escrow is not the signer -> not confirmed
    const mismatch = forwardedEvidence(1, B.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([mismatch.requester, mismatch.reason], [null, "서명자와 이벤트 행위자가 다름"]);
    // an escrow log after the last execution record has no request
    assert.equal(forwardedEvidence(9, B.address, ESCROW, RELAYER, call, r, ctx, describeCall).requester, null);
  });

  it("events that the requests cannot produce (e.g. a nested forwarder call) leave every requester unconfirmed", async () => {
    const a5 = await sign(A, 5n);
    const call: ForwarderCall = { kind: "executeBatch", requests: [a5], atomic: false };
    const r = matchForwardedRequests(call, [exec(2, A.address, 5n), exec(4, C.address, 0n)], ctx);
    assert.equal(r.ok, false);
    const e = forwardedEvidence(1, A.address, ESCROW, RELAYER, call, r, ctx, describeCall);
    assert.deepEqual([e.requester, e.verified, e.submitter], [null, false, RELAYER]);
    // order differs from the requests
    const b0 = await sign(B, 0n);
    assert.equal(matchForwardedRequests({ kind: "executeBatch", requests: [a5, b0], atomic: false }, [exec(2, B.address, 0n), exec(4, A.address, 5n)], ctx).ok, false);
  });

  it("atomic batch (refundReceiver = 0) with an invalid request cannot have succeeded; execute must report success", async () => {
    const forged = { ...(await sign(C, 0n)), from: A.address };
    const a5 = await sign(A, 5n);
    assert.equal(matchForwardedRequests({ kind: "executeBatch", requests: [forged, a5], atomic: true }, [exec(2, A.address, 5n)], ctx).ok, false);
    assert.ok(matchForwardedRequests({ kind: "executeBatch", requests: [forged, a5], atomic: false }, [exec(2, A.address, 5n)], ctx).ok);
    assert.equal(matchForwardedRequests({ kind: "execute", requests: [a5], atomic: true }, [exec(2, A.address, 5n, false)], ctx).ok, false);
  });

  it("direct calls: the sender is the requester only if it is the recorded actor; other routes are never attributed", () => {
    assert.deepEqual([directEvidence(A.address, A.address).requester, directEvidence(A.address, A.address).verified], [A.address, true]);
    assert.deepEqual([directEvidence(A.address, B.address).requester, directEvidence(A.address, B.address).verified], [null, false]);
    const o = otherEvidence(B.address);
    assert.deepEqual([o.route, o.requester, o.submitter], ["OTHER", null, B.address]);
  });
});
