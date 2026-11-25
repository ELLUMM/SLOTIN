import { expect } from "chai";
import { FORWARD_REQUEST_TYPES } from "./helpers/forwarder.js";
import { FORWARDER_NAME, networkHelpers, SettlementOutcome, TERMS_HASH } from "./helpers/jobEscrow.js";
import { ethers, type MetaFixture, metaFixture, relay, relayedCreateJob, relayedHiredJob } from "./helpers/meta.js";

/**
 * Independent verification of a relayed action from public chain data only: the transaction input (the
 * forwarder's execute call, which carries the user's original request and EIP-712 signature), the receipt
 * logs and the known domain (name, version, chainId, forwarder address). No contract call is needed.
 */
async function verifyRelayedTx(f: MetaFixture, txHash: string) {
  const tx = (await ethers.provider.getTransaction(txHash))!;
  const receipt = (await ethers.provider.getTransactionReceipt(txHash))!;
  const { chainId } = await ethers.provider.getNetwork();

  // 1. the original request and signature, from the transaction input
  const call = f.forwarder.interface.parseTransaction({ data: tx.data, value: tx.value })!;
  expect(call.name).to.equal("execute");
  const req = call.args[0];

  // 2. the nonce the forwarder used, from its ExecutedForwardRequest event in the same transaction
  const executed = receipt.logs
    .filter((l) => l.address.toLowerCase() === f.forwarderAddress.toLowerCase())
    .map((l) => f.forwarder.interface.parseLog(l)!)
    .find((e) => e.name === "ExecutedForwardRequest")!;

  // 3. recompute the EIP-712 digest and recover the signer offline
  const domain = { name: FORWARDER_NAME, version: "1", chainId, verifyingContract: f.forwarderAddress };
  const message = {
    from: req.from,
    to: req.to,
    value: req.value,
    gas: req.gas,
    nonce: executed.args.nonce,
    deadline: req.deadline,
    data: req.data,
  };
  const digest = ethers.TypedDataEncoder.hash(domain, FORWARD_REQUEST_TYPES, message);
  const recovered = ethers.recoverAddress(digest, req.signature);

  // 4. the user's intended call, decoded from the signed data
  const inner = f.escrow.interface.parseTransaction({ data: req.data });
  return { tx, receipt, req, executed, recovered, inner };
}

describe("JobEscrow: on-chain evidence of relayed actions (independent signature verification)", function () {
  it("an acceptance: the worker's signature over acceptHire(jobId, offerNonce, termsHash) is recoverable from the tx", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk, relayer } = f;
    const { jobId } = await relayedCreateJob(f, emp);
    await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
    const receipt = await relay(f, wk, f.escrow, "acceptHire", [jobId, 1n, TERMS_HASH]);

    const v = await verifyRelayedTx(f, receipt.hash);
    expect(v.tx.from).to.equal(relayer.address); // submitter (pays gas) ...
    expect(v.recovered).to.equal(wk.address); // ... is not the requester, who signed
    expect(v.req.from).to.equal(wk.address);
    expect(v.executed.args.signer).to.equal(wk.address);
    expect(v.executed.args.success).to.equal(true);
    expect(v.req.to).to.equal(f.escrowAddress);
    expect(v.inner!.name).to.equal("acceptHire");
    expect([...v.inner!.args]).to.deep.equal([jobId, 1n, TERMS_HASH]);

    // the escrow event names the same worker, offer nonce and terms hash
    const hired = receipt.logs
      .filter((l) => l.address.toLowerCase() === f.escrowAddress.toLowerCase())
      .map((l) => f.escrow.interface.parseLog(l)!)
      .find((e) => e.name === "WorkerHired")!;
    expect([hired.args.worker, hired.args.nonce, hired.args.termsHash]).to.deep.equal([wk.address, 1n, TERMS_HASH]);
  });

  it("a settlement agreement: JobFinalized.actor equals the recovered signer, not tx.from", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk, relayer } = f;
    const job = await relayedHiredJob(f, emp, wk);
    await networkHelpers.time.increaseTo(job.workStart);
    await relay(f, emp, f.escrow, "raiseDispute", [job.jobId]);
    await relay(f, wk, f.escrow, "proposeSettlement", [job.jobId, SettlementOutcome.PAY_WORKER]);
    const receipt = await relay(f, emp, f.escrow, "agreeSettlement", [job.jobId, 1n, SettlementOutcome.PAY_WORKER]);

    const v = await verifyRelayedTx(f, receipt.hash);
    const finalized = receipt.logs
      .filter((l) => l.address.toLowerCase() === f.escrowAddress.toLowerCase())
      .map((l) => f.escrow.interface.parseLog(l)!)
      .find((e) => e.name === "JobFinalized")!;
    expect(finalized.args.actor).to.equal(v.recovered);
    expect(v.recovered).to.equal(emp.address);
    expect(v.tx.from).to.equal(relayer.address);
    expect([...v.inner!.args]).to.deep.equal([job.jobId, 1n, SettlementOutcome.PAY_WORKER]);
  });

  it("a tampered copy of the request does not recover the claimed requester", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk } = f;
    const { jobId } = await relayedCreateJob(f, emp);
    const receipt = await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
    const v = await verifyRelayedTx(f, receipt.hash);
    expect(v.recovered).to.equal(emp.address);

    const { chainId } = await ethers.provider.getNetwork();
    const domain = { name: FORWARDER_NAME, version: "1", chainId, verifyingContract: f.forwarderAddress };
    const forgedData = f.escrow.interface.encodeFunctionData("hireWorker", [jobId, f.wk2.address]);
    const digest = ethers.TypedDataEncoder.hash(domain, FORWARD_REQUEST_TYPES, {
      from: v.req.from,
      to: v.req.to,
      value: v.req.value,
      gas: v.req.gas,
      nonce: v.executed.args.nonce,
      deadline: v.req.deadline,
      data: forgedData,
    });
    expect(ethers.recoverAddress(digest, v.req.signature)).to.not.equal(emp.address);
  });
});
