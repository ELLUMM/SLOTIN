import { expect } from "chai";
import {
  cancelNonce,
  CompletionType,
  createHiredJob,
  createJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  schedule,
  SettlementOutcome,
  Status,
  TERMS_HASH,
  WAGE,
  WorkCategory,
} from "./helpers/jobEscrow.js";

/**
 * Reads the full on-chain history of one job the way the backend will (getLogs filtered by the
 * indexed jobId topic, no database), and checks that every item needed for the job confirmation
 * document is present with block time and transaction hash.
 */
describe("JobEscrow: on-chain history (Blockchain Read for timeline / confirmation)", function () {
  async function timeline(escrow: Awaited<ReturnType<typeof deployEscrowFixture>>["escrow"], jobId: bigint) {
    const jobIdTopic = ethers.zeroPadValue(ethers.toBeHex(jobId), 32);
    const logs = await ethers.provider.getLogs({
      address: await escrow.getAddress(),
      fromBlock: 0,
      toBlock: "latest",
      topics: [null, jobIdTopic],
    });
    return Promise.all(
      logs.map(async (log) => {
        const parsed = escrow.interface.parseLog(log)!;
        const block = await ethers.provider.getBlock(log.blockNumber);
        return { name: parsed.name, args: parsed.args, txHash: log.transactionHash, timestamp: block!.timestamp };
      }),
    );
  }

  it("records the complete history of a disputed-then-settled job, in order", async function () {
    const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { workStart, workEnd } = await schedule();
    const jobId = await escrow.nextJobId();

    await escrow.connect(employer).createJob(WAGE, workStart, workEnd, WorkCategory.CAFE, TERMS_HASH);
    await escrow.connect(employer).hireWorker(jobId, worker2.address);
    await escrow.connect(worker2).rejectOffer(jobId, 1n);
    await escrow.connect(employer).hireWorker(jobId, worker.address);
    await escrow.connect(employer).withdrawOffer(jobId, 2n);
    await escrow.connect(employer).hireWorker(jobId, worker.address);
    await escrow.connect(worker).acceptHire(jobId, 3n, TERMS_HASH);
    await escrow.connect(worker).requestCancellation(jobId);
    await escrow.connect(employer).rejectCancellation(jobId, await cancelNonce(escrow, jobId));
    await networkHelpers.time.increaseTo(workStart);
    await escrow.connect(employer).raiseDispute(jobId);
    await escrow.connect(employer).proposeSettlement(jobId, SettlementOutcome.REFUND_EMPLOYER);
    await escrow.connect(worker).rejectSettlement(jobId, 1n);
    await escrow.connect(worker).proposeSettlement(jobId, SettlementOutcome.PAY_WORKER);
    await escrow.connect(worker).withdrawSettlement(jobId, 2n);
    await escrow.connect(worker).proposeSettlement(jobId, SettlementOutcome.PAY_WORKER);
    await escrow.connect(employer).agreeSettlement(jobId, 3n, SettlementOutcome.PAY_WORKER);

    const events = await timeline(escrow, jobId);
    expect(events.map((e) => e.name)).to.deep.equal([
      "JobCreated", // agreed schedule, wage, deposit
      "WorkerOffered",
      "OfferRejected",
      "WorkerOffered",
      "OfferWithdrawn",
      "WorkerOffered", // hiring offer
      "WorkerHired", // hiring acceptance
      "CancellationRequested",
      "CancellationRejected",
      "DisputeRaised",
      "SettlementProposed",
      "SettlementRejected",
      "SettlementProposed",
      "SettlementWithdrawn",
      "SettlementProposed",
      "JobFinalized", // agreement + final payment
    ]);

    // every entry carries a transaction hash and a block time, in non-decreasing time order
    for (let i = 0; i < events.length; i++) {
      expect(events[i].txHash).to.match(/^0x[0-9a-f]{64}$/);
      if (i > 0) expect(events[i].timestamp).to.be.greaterThanOrEqual(events[i - 1].timestamp);
    }

    const created = events[0].args;
    expect([created.employer, created.wage, created.workStart, created.workEnd]).to.deep.equal([
      employer.address,
      WAGE,
      workStart,
      workEnd,
    ]);
    const hired = events[6].args;
    expect([hired.employer, hired.worker]).to.deep.equal([employer.address, worker.address]);
    const finalized = events.at(-1)!.args;
    expect([finalized.status, finalized.completionType, finalized.recipient, finalized.amount]).to.deep.equal([
      Status.PAID,
      CompletionType.DISPUTE_PAID,
      worker.address,
      WAGE,
    ]);

    // the agreeing party is recorded in the event itself (actor), independent of tx.from
    expect(finalized.actor).to.equal(employer.address);
    const agreeTx = await ethers.provider.getTransaction(events.at(-1)!.txHash);
    expect(agreeTx!.from).to.equal(employer.address); // direct call here, so both agree

    // current state for "status at query time"
    const job = await escrow.getJob(jobId);
    expect(job.status).to.equal(Status.PAID);
    expect(job.settlementNonce).to.equal(3n);
    expect(job.cancelNonce).to.equal(1n);
  });

  it("links every offer response to its offer through the offer nonce", async function () {
    const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { workStart, workEnd } = await schedule();
    const jobId = await escrow.nextJobId();

    await escrow.connect(employer).createJob(WAGE, workStart, workEnd, WorkCategory.CAFE, TERMS_HASH);
    await escrow.connect(employer).hireWorker(jobId, worker.address); // offer 1
    await escrow.connect(employer).withdrawOffer(jobId, 1n);
    await escrow.connect(employer).hireWorker(jobId, worker.address); // offer 2, same worker
    await escrow.connect(worker).rejectOffer(jobId, 2n);
    await escrow.connect(employer).hireWorker(jobId, worker2.address); // offer 3
    await escrow.connect(worker2).acceptHire(jobId, 3n, TERMS_HASH);

    const offerEvents = ["WorkerOffered", "OfferWithdrawn", "OfferRejected", "WorkerHired"];
    const events = (await timeline(escrow, jobId)).filter((e) => offerEvents.includes(e.name));
    expect(events.map((e) => [e.name, e.args.worker, e.args.nonce])).to.deep.equal([
      ["WorkerOffered", worker.address, 1n],
      ["OfferWithdrawn", worker.address, 1n],
      ["WorkerOffered", worker.address, 2n],
      ["OfferRejected", worker.address, 2n],
      ["WorkerOffered", worker2.address, 3n],
      ["WorkerHired", worker2.address, 3n],
    ]);

    // each response refers to exactly one offer of the same job, worker and nonce
    const offers = new Map(events.filter((e) => e.name === "WorkerOffered").map((e) => [e.args.nonce, e]));
    for (const response of events.filter((e) => e.name !== "WorkerOffered")) {
      const offer = offers.get(response.args.nonce)!;
      expect(offer.args.worker).to.equal(response.args.worker);
      expect(offer.args.employer).to.equal(response.args.employer);
    }
    expect((await escrow.getJob(jobId)).offerNonce).to.equal(3n);
  });

  it("emits JobFinalized exactly once per job across all close paths", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const jobs = [
      await createJob(escrow, employer), // cancel
      await createHiredJob(escrow, employer, worker), // approve
    ];
    await escrow.connect(employer).cancelJob(jobs[0].jobId);
    await networkHelpers.time.increaseTo(jobs[1].workEnd);
    await escrow.connect(employer).approveCompletion(jobs[1].jobId);

    for (const { jobId } of jobs) {
      const finals = (await timeline(escrow, jobId)).filter((e) => e.name === "JobFinalized");
      expect(finals.length).to.equal(1);
    }
  });

  it("supports per-employer and per-worker queries through indexed topics", async function () {
    const { escrow, employer, employer2, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
    const a = await createHiredJob(escrow, employer, worker);
    const b = await createHiredJob(escrow, employer2, worker);
    const c = await createHiredJob(escrow, employer, worker2);

    const byEmployer = await escrow.queryFilter(escrow.filters.JobCreated(undefined, employer.address));
    expect(byEmployer.map((l) => l.args.jobId)).to.deep.equal([a.jobId, c.jobId]);

    const byWorker = await escrow.queryFilter(escrow.filters.WorkerHired(undefined, undefined, worker.address));
    expect(byWorker.map((l) => l.args.jobId)).to.deep.equal([a.jobId, b.jobId]);

    const finalsForWorker = await escrow.queryFilter(escrow.filters.JobFinalized(undefined, undefined, worker.address));
    expect(finalsForWorker.length).to.equal(0); // nothing finalized yet
  });
});
