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
  SettlementOutcome,
  Status,
  TERMS_HASH,
  WorkCategory,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: raiseDispute (employer only, workStart <= now < deadline)", function () {
  it("moves HIRED to DISPUTED at workStart, emits DisputeRaised and keeps funds frozen", async function () {
    const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { jobId, wage, workStart } = await createHiredJob(escrow, employer, worker);

    await atTimestamp(workStart);
    await expect(escrow.connect(employer).raiseDispute(jobId))
      .to.emit(escrow, "DisputeRaised")
      .withArgs(jobId, employer.address, worker.address);

    expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);
    expect(await token.balanceOf(escrowAddress)).to.equal(wage);
  });

  it("time window: fails at workStart - 1, succeeds during work and at deadline - 1, fails at deadline", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const a = await createHiredJob(escrow, employer, worker);
    const b = await createHiredJob(escrow, employer, worker);
    const c = await createHiredJob(escrow, employer, worker);
    const d = await createHiredJob(escrow, employer, worker);

    await atTimestamp(a.workStart - 1n);
    await expect(escrow.connect(employer).raiseDispute(a.jobId))
      .to.be.revertedWithCustomError(escrow, "WorkNotStarted")
      .withArgs(a.jobId);

    await atTimestamp(b.workStart + (b.workEnd - b.workStart) / 2n); // during work, before workEnd
    await expect(escrow.connect(employer).raiseDispute(b.jobId)).to.emit(escrow, "DisputeRaised");

    await atTimestamp(deadlineOf(c) - 1n);
    await expect(escrow.connect(employer).raiseDispute(c.jobId)).to.emit(escrow, "DisputeRaised");

    await atTimestamp(deadlineOf(d));
    await expect(escrow.connect(employer).raiseDispute(d.jobId))
      .to.be.revertedWithCustomError(escrow, "DeadlinePassed")
      .withArgs(d.jobId);
  });

  it("can only be raised by the job's employer (no worker dispute function)", async function () {
    const { escrow, admin, employer, employer2, worker, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { jobId, workStart } = await createHiredJob(escrow, employer, worker);
    await networkHelpers.time.increaseTo(workStart);

    for (const caller of [worker, employer2, outsider, admin]) {
      await expect(escrow.connect(caller).raiseDispute(jobId))
        .to.be.revertedWithCustomError(escrow, "NotJobEmployer")
        .withArgs(jobId);
    }

    const disputeFunctions: string[] = [];
    escrow.interface.forEachFunction((f) => {
      if (/dispute/i.test(f.name) && !f.constant) disputeFunctions.push(f.name);
    });
    expect(disputeFunctions).to.deep.equal(["raiseDispute"]);
  });

  it("stores no reason or evidence (jobId is the only input)", async function () {
    const { escrow } = await networkHelpers.loadFixture(deployEscrowFixture);
    const fragment = escrow.interface.getFunction("raiseDispute")!;
    expect(fragment.inputs.map((i) => i.type)).to.deep.equal(["uint256"]);
  });

  it("requires HIRED (not FUNDED, OFFERED, already DISPUTED or PAID)", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const funded = await createJob(escrow, employer);
    const offered = await createOfferedJob(escrow, employer, worker);
    const paid = await createHiredJob(escrow, employer, worker);
    const disputed = await createDisputedJob(escrow, employer, worker);
    await networkHelpers.time.increaseTo(paid.workEnd > disputed.workStart ? paid.workEnd : disputed.workStart + 1n);
    await escrow.connect(employer).approveCompletion(paid.jobId);

    await expect(escrow.connect(employer).raiseDispute(funded.jobId))
      .to.be.revertedWithCustomError(escrow, "InvalidStatus")
      .withArgs(funded.jobId, Status.FUNDED);
    await expect(escrow.connect(employer).raiseDispute(offered.jobId))
      .to.be.revertedWithCustomError(escrow, "InvalidStatus")
      .withArgs(offered.jobId, Status.OFFERED);
    await expect(escrow.connect(employer).raiseDispute(disputed.jobId))
      .to.be.revertedWithCustomError(escrow, "InvalidStatus")
      .withArgs(disputed.jobId, Status.DISPUTED);
    await expect(escrow.connect(employer).raiseDispute(paid.jobId))
      .to.be.revertedWithCustomError(escrow, "InvalidStatus")
      .withArgs(paid.jobId, Status.PAID);
  });

  describe("DISPUTED freezes the normal paths", function () {
    it("blocks completion approval, timeout claim, cancellation and expiry", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createDisputedJob(escrow, employer, worker);

      await networkHelpers.time.increaseTo(job.workEnd);
      await expect(escrow.connect(employer).approveCompletion(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.DISPUTED);

      await networkHelpers.time.increaseTo(deadlineOf(job));
      await expect(escrow.connect(worker).claimPayment(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.DISPUTED);

      await expect(escrow.connect(employer).cancelJob(job.jobId)).to.be.revertedWithCustomError(escrow, "InvalidStatus");
      await expect(escrow.connect(employer).expireJob(job.jobId)).to.be.revertedWithCustomError(escrow, "InvalidStatus");
      await expect(escrow.connect(worker).requestCancellation(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );

      expect(await token.balanceOf(escrowAddress)).to.equal(job.wage);
      expect((await escrow.getJob(job.jobId)).status).to.equal(Status.DISPUTED);
    });

    it("stays frozen indefinitely without agreement and has no resolution deadline", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createDisputedJob(escrow, employer, worker);

      await networkHelpers.time.increaseTo(deadlineOf(job) + 3n * 365n * 24n * 3600n); // 3 years later
      expect((await escrow.getJob(job.jobId)).status).to.equal(Status.DISPUTED);
      expect(await token.balanceOf(escrowAddress)).to.equal(job.wage);

      // agreement is still possible after any amount of time
      await escrow.connect(worker).proposeSettlement(job.jobId, SettlementOutcome.PAY_WORKER);
      await expect(escrow.connect(employer).agreeSettlement(job.jobId, 1n, SettlementOutcome.PAY_WORKER)).to.emit(
        escrow,
        "JobFinalized",
      );
    });

    it("clears a stale cancellation request when the dispute is raised", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(job.jobId); // left unanswered
      await networkHelpers.time.increaseTo(job.workStart);
      await escrow.connect(employer).raiseDispute(job.jobId);

      expect((await escrow.getJob(job.jobId)).cancelRequester).to.equal(ethers.ZeroAddress);
    });
  });

  it("a revoked employer can still raise a dispute on a HIRED job", async function () {
    const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const job = await createHiredJob(escrow, employer, worker);
    await escrow.connect(admin).revokeEmployer(employer.address);

    await networkHelpers.time.increaseTo(job.workStart);
    await expect(escrow.connect(employer).raiseDispute(job.jobId)).to.emit(escrow, "DisputeRaised");
  });

  it("raiseDispute works for the largest uint64 workEnd without overflow", async function () {
    const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
    const maxU64 = 2n ** 64n - 1n;
    const jobId = await escrow.nextJobId();
    await escrow.connect(employer).createJob(1n, maxU64 - 1n, maxU64, WorkCategory.CAFE, TERMS_HASH);
    await escrow.connect(employer).hireWorker(jobId, worker.address);
    await escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH);

    await expect(escrow.connect(employer).raiseDispute(jobId))
      .to.be.revertedWithCustomError(escrow, "WorkNotStarted")
      .withArgs(jobId);
  });
});
