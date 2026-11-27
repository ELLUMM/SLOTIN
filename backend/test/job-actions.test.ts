/** Unit cases of shared/jobs/actions.ts (the real-contract matrix is test/chain/job-actions.test.ts). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { availableActions, type JobReads, ZERO_ADDRESS } from "../../shared/jobs/actions.ts";
import { termsIntegrityProblems } from "../../shared/terms/integrity.ts";
import { keccak256 } from "ethers";

const E = "0x00000000000000000000000000000000000000E1";
const W = "0x00000000000000000000000000000000000000A1";
const base = (over: Partial<JobReads["job"]> = {}, rest: Partial<JobReads> = {}): JobReads => ({
  job: { status: "FUNDED", employer: E, worker: ZERO_ADDRESS, workStart: 1000n, workEnd: 2000n, offerNonce: 0, cancelRequester: ZERO_ADDRESS, cancelNonce: 0n, ...over },
  now: 500n,
  deadline: 2000n + 72n * 3600n,
  pendingCancellationRequester: ZERO_ADDRESS,
  pendingSettlement: { proposer: ZERO_ADDRESS, nonce: 0n, outcome: "NONE" },
  ...rest,
});
const names = (r: JobReads, me: string) => availableActions(r, me).map((a) => `${a.name}${a.args.length ? `(${a.args.join(",")})` : ""}`);

describe("job actions (unit)", () => {
  it("nonces come from the same read; addresses compare case-insensitively; outsiders get nothing", () => {
    const offered = base({ status: "OFFERED", worker: W, offerNonce: 3 });
    assert.deepEqual(names(offered, E.toLowerCase()), ["withdrawOffer(3)", "cancelJob"]);
    assert.deepEqual(names(offered, W), ["acceptHire(3)", "rejectOffer(3)"]);
    assert.deepEqual(names(offered, "0x00000000000000000000000000000000000000B1"), []);
    const hired = base({ status: "HIRED", worker: W, cancelRequester: W, cancelNonce: 5n }, { pendingCancellationRequester: W });
    assert.deepEqual(names(hired, E), ["agreeCancellation(5)", "rejectCancellation(5)"]);
    assert.deepEqual(names(hired, W), []); // own request: wait for the answer
    const settling = base({ status: "DISPUTED", worker: W }, { pendingSettlement: { proposer: E, nonce: 2n, outcome: "REFUND_EMPLOYER" } });
    assert.deepEqual(names(settling, W), ["agreeSettlement(2,REFUND_EMPLOYER)", "rejectSettlement(2)"]);
    assert.deepEqual(names(settling, E), ["withdrawSettlement(2)"]);
  });

  it("time boundaries use the latest block time: start, end, deadline", () => {
    const hired = (now: bigint) => base({ status: "HIRED", worker: W }, { now });
    assert.deepEqual(names(hired(999n), E), ["requestCancellation"]);
    assert.deepEqual(names(hired(1000n), E), ["raiseDispute"]);
    assert.deepEqual(names(hired(2000n), E), ["approveCompletion", "raiseDispute"]);
    assert.deepEqual(names(hired(2000n + 72n * 3600n), E), []);
    assert.deepEqual(names(hired(2000n + 72n * 3600n), W), ["claimPayment"]);
    assert.deepEqual(names(base({}, { now: 1000n }), E), ["expireJob"]);
  });

  it("terms integrity: hash and every on-chain value; mismatch fields are named", () => {
    const json = '{"chainId":"31337","employer":"0x00000000000000000000000000000000000000e1","escrow":"0x00000000000000000000000000000000000000c1","qualification":{"combine":"AND","externalMonthsMin":"0","slotinCountMin":"0"},"salt":"0x' + "11".repeat(32) + '","schemaVersion":"1","title":"t","wage":"5","workCategoryCode":"3","workEnd":"2000","workLocation":"l","workStart":"1000","workplaceName":"w"}';
    const job = { employer: E, wage: 5n, workStart: 1000n, workEnd: 2000n, workCategoryCode: 3, termsHash: keccak256(new TextEncoder().encode(json)) };
    const chain = { chainId: 31337, escrow: "0x00000000000000000000000000000000000000C1" };
    assert.deepEqual(termsIntegrityProblems(json, job, chain, keccak256), []);
    assert.deepEqual(termsIntegrityProblems(json, { ...job, wage: 6n, workCategoryCode: 1 }, chain, keccak256), ["wage", "workCategoryCode"]);
    assert.deepEqual(termsIntegrityProblems(json, { ...job, termsHash: keccak256("0x01") }, { ...chain, chainId: 1 }, keccak256), ["termsHash", "chainId"]);
  });
});
