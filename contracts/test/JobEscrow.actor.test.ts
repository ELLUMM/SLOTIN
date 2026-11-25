import { expect } from "chai";
import {
  atTimestamp,
  createDisputedJob,
  createHiredJob,
  createJob,
  createOfferedJob,
  deadlineOf,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  schedule,
  SettlementOutcome,
  TERMS_HASH,
  WAGE,
  WorkCategory,
} from "./helpers/jobEscrow.js";

type Fixture = Awaited<ReturnType<typeof deployEscrowFixture>>;

/** The JobFinalized event emitted by a transaction (exactly one). */
async function finalizedIn(escrow: Fixture["escrow"], txPromise: Promise<{ hash: string }>) {
  const tx = await txPromise;
  const receipt = (await ethers.provider.getTransactionReceipt(tx.hash))!;
  const events = receipt.logs
    .map((l) => escrow.interface.parseLog(l))
    .filter((e) => e !== null && e.name === "JobFinalized");
  expect(events.length).to.equal(1);
  return { event: events[0]!, from: (await ethers.provider.getTransaction(tx.hash))!.from };
}

/**
 * JobFinalized.actor records who finalized the job, independently of tx.from (which will be the
 * relayer once calls are relayed). Every other job event already names its actor in its own fields.
 */
describe("JobEscrow: actor recorded in JobFinalized", function () {
  it("records the employer for cancelJob and expireJob", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const toCancel = await createOfferedJob(escrow, employer, worker);
    const toExpire = await createJob(escrow, employer);

    expect((await finalizedIn(escrow, escrow.connect(employer).cancelJob(toCancel.jobId))).event.args.actor).to.equal(
      employer.address,
    );
    await atTimestamp(toExpire.workStart);
    expect((await finalizedIn(escrow, escrow.connect(employer).expireJob(toExpire.jobId))).event.args.actor).to.equal(
      employer.address,
    );
  });

  it("records the agreeing party for mutual cancellation (either side)", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const a = await createHiredJob(escrow, employer, worker);
    const b = await createHiredJob(escrow, employer, worker);

    await escrow.connect(worker).requestCancellation(a.jobId);
    const byEmployer = await finalizedIn(escrow, escrow.connect(employer).agreeCancellation(a.jobId, 1n));
    expect(byEmployer.event.args.actor).to.equal(employer.address);

    await escrow.connect(employer).requestCancellation(b.jobId);
    const byWorker = await finalizedIn(escrow, escrow.connect(worker).agreeCancellation(b.jobId, 1n));
    expect(byWorker.event.args.actor).to.equal(worker.address);
  });

  it("records the employer for approveCompletion and the worker for claimPayment", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const a = await createHiredJob(escrow, employer, worker);
    const b = await createHiredJob(escrow, employer, worker);

    await atTimestamp(a.workEnd);
    expect((await finalizedIn(escrow, escrow.connect(employer).approveCompletion(a.jobId))).event.args.actor).to.equal(
      employer.address,
    );
    await atTimestamp(deadlineOf(b));
    expect((await finalizedIn(escrow, escrow.connect(worker).claimPayment(b.jobId))).event.args.actor).to.equal(
      worker.address,
    );
  });

  it("records the agreeing counterparty for every settlement combination", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    for (const [proposer, responder] of [
      [employer, worker],
      [worker, employer],
    ]) {
      for (const outcome of [SettlementOutcome.PAY_WORKER, SettlementOutcome.REFUND_EMPLOYER]) {
        const { jobId } = await createDisputedJob(escrow, employer, worker);
        await escrow.connect(proposer).proposeSettlement(jobId, outcome);
        const { event } = await finalizedIn(escrow, escrow.connect(responder).agreeSettlement(jobId, 1n, outcome));
        expect(event.args.actor).to.equal(responder.address);
        expect([event.args.employer, event.args.worker]).to.deep.equal([employer.address, worker.address]);
      }
    }
  });

  it("is the calling account (msg.sender), not the transaction sender, when a contract acts as a party", async function () {
    const { escrow, token, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const escrowAddress = await escrow.getAddress();
    const party = await ethers.deployContract("ReentrancyAttacker", [escrowAddress, await token.getAddress()]);
    const partyAddress = await party.getAddress();
    const iface = escrow.interface;

    // contract as employer: create and cancel through it; the EOA `worker` sends the transactions
    await escrow.connect(admin).grantEmployer(partyAddress);
    await token.connect(employer).transfer(partyAddress, WAGE);
    await party.approveEscrow(ethers.MaxUint256);
    const s = await schedule();
    const jobId = await escrow.nextJobId();
    await party
      .connect(worker)
      .execute(iface.encodeFunctionData("createJob", [WAGE, s.workStart, s.workEnd, WorkCategory.CAFE, TERMS_HASH]));

    const cancel = await finalizedIn(
      escrow,
      party.connect(worker).execute(iface.encodeFunctionData("cancelJob", [jobId])),
    );
    expect(cancel.from).to.equal(worker.address);
    expect(cancel.event.args.actor).to.equal(partyAddress);
    expect(cancel.event.args.employer).to.equal(partyAddress);

    // contract as worker: accept and claim through it; the EOA `admin` sends the transactions
    const hired = await createOfferedJob(escrow, employer, worker); // placeholder offer to another worker
    await escrow.connect(employer).withdrawOffer(hired.jobId, 1n);
    await escrow.connect(employer).hireWorker(hired.jobId, partyAddress);
    await party.connect(admin).execute(iface.encodeFunctionData("acceptHire", [hired.jobId, 2n, TERMS_HASH]));
    await atTimestamp(deadlineOf(hired));
    const claim = await finalizedIn(
      escrow,
      party.connect(admin).execute(iface.encodeFunctionData("claimPayment", [hired.jobId])),
    );
    expect(claim.from).to.equal(admin.address);
    expect(claim.event.args.actor).to.equal(partyAddress);
    expect(claim.event.args.recipient).to.equal(partyAddress);
  });
});
