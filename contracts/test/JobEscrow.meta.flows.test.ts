import { expect } from "chai";
import { signCall } from "./helpers/forwarder.js";
import {
  CompletionType,
  deadlineOf,
  lockedSum,
  networkHelpers,
  schedule,
  SettlementOutcome,
  Status,
  TERMS_HASH,
  WAGE,
  WorkCategory,
} from "./helpers/jobEscrow.js";
import {
  escrowEvents,
  ethers,
  type MetaFixture,
  metaFixture,
  relay,
  relayedCreateJob,
  relayedHiredJob,
  relayerSpend,
} from "./helpers/meta.js";

const time = networkHelpers.time;

async function ethOf(...addresses: string[]) {
  return Promise.all(addresses.map((a) => ethers.provider.getBalance(a)));
}

function finalizedOf(f: MetaFixture, receipt: Parameters<typeof escrowEvents>[1]) {
  return escrowEvents(f, receipt).find((e) => e.name === "JobFinalized")!;
}

/**
 * Every user action through the ERC-2771 forwarder, by users that hold no ETH. The relayer pays all gas;
 * events and state attribute every action to the signer.
 */
describe("JobEscrow: relayed user flows (ERC-2771, zero-ETH users)", function () {
  beforeEach(function () {
    relayerSpend.total = 0n;
  });

  it("runs a whole job with zero-ETH users; only the relayer pays gas and actors are the signers", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk, relayer } = f;
    expect(await ethOf(emp.address, wk.address)).to.deep.equal([0n, 0n]);
    const relayerBefore = await ethers.provider.getBalance(relayer.address);

    const job = await relayedHiredJob(f, emp, wk);
    const hired = await f.escrow.getJob(job.jobId);
    expect([hired.employer, hired.worker, hired.status]).to.deep.equal([emp.address, wk.address, Status.HIRED]);

    await time.increaseTo(job.workEnd);
    const receipt = await relay(f, emp, f.escrow, "approveCompletion", [job.jobId]);
    const fin = finalizedOf(f, receipt);
    expect([fin.args.status, fin.args.completionType, fin.args.recipient, fin.args.actor]).to.deep.equal([
      Status.PAID,
      CompletionType.NORMAL,
      wk.address,
      emp.address,
    ]);
    expect(receipt.from).to.equal(relayer.address); // tx.from is the relayer, the actor is the signer
    expect(await f.token.balanceOf(wk.address)).to.equal(WAGE);

    expect(await ethOf(emp.address, wk.address)).to.deep.equal([0n, 0n]);
    expect(relayerBefore - (await ethers.provider.getBalance(relayer.address))).to.equal(relayerSpend.total);
    expect(relayerSpend.total > 0n).to.equal(true);
  });

  it("createJob takes the deposit from the signer's own allowance, never from the relayer or forwarder", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, relayer, forwarderAddress } = f;
    const job = await relayedCreateJob(f, emp);

    const created = escrowEvents(f, job.receipt).find((e) => e.name === "JobCreated")!;
    expect([created.args.employer, created.args.workCategoryCode, created.args.termsHash]).to.deep.equal([
      emp.address,
      WorkCategory.CAFE,
      TERMS_HASH,
    ]);
    expect(await f.token.allowance(emp.address, f.escrowAddress)).to.equal(0n); // exact approval used up
    expect(await f.token.balanceOf(f.escrowAddress)).to.equal(WAGE);
    for (const other of [relayer.address, forwarderAddress]) {
      expect(await f.token.balanceOf(other)).to.equal(0n);
      expect(await f.token.allowance(other, f.escrowAddress)).to.equal(0n);
    }
  });

  it("offer, reject, re-offer, withdraw and accept are attributed to the signers", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk, wk2 } = f;
    const { jobId } = await relayedCreateJob(f, emp);

    let r = await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
    expect(escrowEvents(f, r)[0].args.employer).to.equal(emp.address);
    r = await relay(f, wk, f.escrow, "rejectOffer", [jobId, 1n]);
    expect([escrowEvents(f, r)[0].name, escrowEvents(f, r)[0].args.worker]).to.deep.equal(["OfferRejected", wk.address]);
    await relay(f, emp, f.escrow, "hireWorker", [jobId, wk2.address]);
    r = await relay(f, emp, f.escrow, "withdrawOffer", [jobId, 2n]);
    expect(escrowEvents(f, r)[0].name).to.equal("OfferWithdrawn");
    await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
    r = await relay(f, wk, f.escrow, "acceptHire", [jobId, 3n, TERMS_HASH]);
    expect(escrowEvents(f, r)[0].args.worker).to.equal(wk.address);
    expect(escrowEvents(f, r)[0].args.termsHash).to.equal(TERMS_HASH);
    expect((await f.escrow.getJob(jobId)).status).to.equal(Status.HIRED);
  });

  it("pre-hire cancel and expiry refund the signer-employer with the signer as actor", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk } = f;
    const toCancel = await relayedCreateJob(f, emp);
    await relay(f, emp, f.escrow, "hireWorker", [toCancel.jobId, wk.address]);
    const toExpire = await relayedCreateJob(f, emp);

    let fin = finalizedOf(f, await relay(f, emp, f.escrow, "cancelJob", [toCancel.jobId]));
    expect([fin.args.completionType, fin.args.recipient, fin.args.actor]).to.deep.equal([
      CompletionType.CANCELLED_BY_EMPLOYER,
      emp.address,
      emp.address,
    ]);
    await time.increaseTo(toExpire.workStart);
    fin = finalizedOf(f, await relay(f, emp, f.escrow, "expireJob", [toExpire.jobId]));
    expect([fin.args.completionType, fin.args.actor]).to.deep.equal([CompletionType.EXPIRED, emp.address]);
    expect(await f.token.balanceOf(f.escrowAddress)).to.equal(0n);
  });

  it("mutual cancellation: request, reject, request again and agree, all relayed", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk } = f;
    const { jobId } = await relayedHiredJob(f, emp, wk);

    let r = await relay(f, wk, f.escrow, "requestCancellation", [jobId]);
    expect(escrowEvents(f, r)[0].args.requester).to.equal(wk.address);
    expect(await f.escrow.pendingCancellationRequester(jobId)).to.equal(wk.address);
    r = await relay(f, emp, f.escrow, "rejectCancellation", [jobId, 1n]);
    expect([escrowEvents(f, r)[0].args.requester, escrowEvents(f, r)[0].args.rejecter]).to.deep.equal([
      wk.address,
      emp.address,
    ]);
    await relay(f, emp, f.escrow, "requestCancellation", [jobId]);
    const fin = finalizedOf(f, await relay(f, wk, f.escrow, "agreeCancellation", [jobId, 2n]));
    expect([fin.args.completionType, fin.args.recipient, fin.args.actor]).to.deep.equal([
      CompletionType.CANCELLED_MUTUAL,
      emp.address,
      wk.address,
    ]);
  });

  it("timeout claim after 72h is made by the signer-worker", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk } = f;
    const job = await relayedHiredJob(f, emp, wk);
    await time.increaseTo(deadlineOf(job));
    const fin = finalizedOf(f, await relay(f, wk, f.escrow, "claimPayment", [job.jobId]));
    expect([fin.args.completionType, fin.args.recipient, fin.args.actor]).to.deep.equal([
      CompletionType.TIMEOUT,
      wk.address,
      wk.address,
    ]);
    expect(await f.token.balanceOf(wk.address)).to.equal(WAGE);
  });

  it("dispute and settlement: raise, propose, reject, propose, withdraw, propose, agree", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk } = f;
    const job = await relayedHiredJob(f, emp, wk);
    await time.increaseTo(job.workStart);

    let r = await relay(f, emp, f.escrow, "raiseDispute", [job.jobId]);
    expect([escrowEvents(f, r)[0].name, escrowEvents(f, r)[0].args.employer]).to.deep.equal(["DisputeRaised", emp.address]);
    r = await relay(f, emp, f.escrow, "proposeSettlement", [job.jobId, SettlementOutcome.REFUND_EMPLOYER]);
    expect(escrowEvents(f, r)[0].args.proposer).to.equal(emp.address);
    r = await relay(f, wk, f.escrow, "rejectSettlement", [job.jobId, 1n]);
    expect(escrowEvents(f, r)[0].args.rejecter).to.equal(wk.address);
    await relay(f, wk, f.escrow, "proposeSettlement", [job.jobId, SettlementOutcome.PAY_WORKER]);
    r = await relay(f, wk, f.escrow, "withdrawSettlement", [job.jobId, 2n]);
    expect(escrowEvents(f, r)[0].args.proposer).to.equal(wk.address);
    await relay(f, wk, f.escrow, "proposeSettlement", [job.jobId, SettlementOutcome.PAY_WORKER]);
    const fin = finalizedOf(
      f,
      await relay(f, emp, f.escrow, "agreeSettlement", [job.jobId, 3n, SettlementOutcome.PAY_WORKER]),
    );
    expect([fin.args.completionType, fin.args.recipient, fin.args.actor]).to.deep.equal([
      CompletionType.DISPUTE_PAID,
      wk.address,
      emp.address,
    ]);
  });

  it("mixes direct and relayed calls on the same job (the direct path stays open)", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { employer, wk, worker } = f; // `employer` and `worker` hold ETH and call directly
    const a = await relayedCreateJob(f, employer); // the funded Hardhat employer can also use the relayer
    await f.escrow.connect(employer).hireWorker(a.jobId, wk.address); // direct
    await relay(f, wk, f.escrow, "acceptHire", [a.jobId, 1n, TERMS_HASH]); // relayed
    await time.increaseTo(a.workEnd);
    const direct = await (await f.escrow.connect(employer).approveCompletion(a.jobId)).wait();
    expect(finalizedOf(f, direct!).args.actor).to.equal(employer.address);

    const b = await relayedCreateJob(f, employer);
    await relay(f, employer, f.escrow, "hireWorker", [b.jobId, worker.address]); // relayed
    await f.escrow.connect(worker).acceptHire(b.jobId, 1n, TERMS_HASH); // direct
    await time.increaseTo(deadlineOf(b));
    const claim = await relay(f, worker, f.escrow, "claimPayment", [b.jobId]); // relayed again
    expect(finalizedOf(f, claim).args.actor).to.equal(worker.address);
  });

  it("keeps the fund invariant across relayed and direct activity", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { emp, wk, wk2 } = f;
    const a = await relayedHiredJob(f, emp, wk);
    await relayedHiredJob(f, emp, wk2);
    await relayedCreateJob(f, emp);
    expect(await f.token.balanceOf(f.escrowAddress)).to.equal(await lockedSum(f.escrow));

    await time.increaseTo(a.workEnd);
    await relay(f, emp, f.escrow, "approveCompletion", [a.jobId]);
    expect(await f.token.balanceOf(f.escrowAddress)).to.equal(await lockedSum(f.escrow));
    expect(await f.token.balanceOf(f.escrowAddress)).to.equal(2n * WAGE);
  });

  it("reentrancy guard still holds when the finalizing call comes through the forwarder", async function () {
    const f = await networkHelpers.loadFixture(metaFixture);
    const { admin, employer, forwarder, forwarderAddress, relayer } = f;
    // escrow over a hook token; the attacker contract is the hired worker and re-enters on payout
    const hostile = await ethers.deployContract("HostileToken");
    const escrow = await ethers.deployContract("JobEscrow", [await hostile.getAddress(), forwarderAddress]);
    const escrowAddress = await escrow.getAddress();
    const attacker = await ethers.deployContract("ReentrancyAttacker", [escrowAddress, await hostile.getAddress()]);
    const attackerAddress = await attacker.getAddress();
    await escrow.connect(admin).grantEmployer(employer.address);
    await hostile.mint(employer.address, WAGE);
    await hostile.connect(employer).approve(escrowAddress, WAGE);

    const { workStart, workEnd } = await schedule();
    await escrow.connect(employer).createJob(WAGE, workStart, workEnd, WorkCategory.CAFE, TERMS_HASH);
    await escrow.connect(employer).hireWorker(1n, attackerAddress);
    await attacker.execute(escrow.interface.encodeFunctionData("acceptHire", [1n, 1n, TERMS_HASH]));
    await attacker.setReentryCall(escrow.interface.encodeFunctionData("claimPayment", [1n]));
    await hostile.setHookEnabled(true);
    await time.increaseTo(workEnd);

    // the employer approves completion through the relayer; the payout hook tries to re-enter
    const request = await signCall(employer, forwarder, escrow, "approveCompletion", [1n]);
    await forwarder.connect(relayer).execute(request);

    expect(await attacker.hookCalls()).to.equal(1n);
    expect(await attacker.reentrySucceeded()).to.equal(false);
    expect(await hostile.balanceOf(attackerAddress)).to.equal(WAGE);
    expect((await escrow.getJob(1n)).status).to.equal(Status.PAID);
  });
});
