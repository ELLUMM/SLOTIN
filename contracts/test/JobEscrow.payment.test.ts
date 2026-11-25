import { expect } from "chai";
import {
  atTimestamp,
  CompletionType,
  createHiredJob,
  createJob,
  createOfferedJob,
  deadlineOf,
  deployEscrowFixture,
  DISPUTE_WINDOW,
  ethers,
  networkHelpers,
  Status,
  TERMS_HASH,
  WorkCategory,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: completion approval and 72h timeout claim", function () {
  describe("deadline", function () {
    it("DISPUTE_WINDOW is 72 hours and paymentDeadline = workEnd + 72h", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);

      expect(await escrow.DISPUTE_WINDOW()).to.equal(DISPUTE_WINDOW);
      expect(DISPUTE_WINDOW).to.equal(259_200n);
      expect(await escrow.paymentDeadline(job.jobId)).to.equal(job.workEnd + DISPUTE_WINDOW);
    });

    it("does not overflow for the largest uint64 workEnd (no panic; defined errors only)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const maxU64 = 2n ** 64n - 1n;
      const jobId = await escrow.nextJobId();
      await escrow.connect(employer).createJob(1n, maxU64 - 1n, maxU64, WorkCategory.CAFE, TERMS_HASH);
      await escrow.connect(employer).hireWorker(jobId, worker.address);
      await escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH);

      expect(await escrow.paymentDeadline(jobId)).to.equal(maxU64 + DISPUTE_WINDOW);
      await expect(escrow.connect(worker).claimPayment(jobId))
        .to.be.revertedWithCustomError(escrow, "DeadlineNotReached")
        .withArgs(jobId);
      await expect(escrow.connect(employer).approveCompletion(jobId))
        .to.be.revertedWithCustomError(escrow, "WorkNotEnded")
        .withArgs(jobId);
    });

    it("paymentDeadline rejects unknown jobs", async function () {
      const { escrow } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(escrow.paymentDeadline(7n)).to.be.revertedWithCustomError(escrow, "JobNotFound").withArgs(7n);
    });
  });

  describe("approveCompletion (workEnd <= now < deadline)", function () {
    it("pays the full wage to the worker immediately (PAID / NORMAL)", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workEnd } = await createHiredJob(escrow, employer, worker);

      await atTimestamp(workEnd);
      const tx = escrow.connect(employer).approveCompletion(jobId);
      await expect(tx)
        .to.emit(escrow, "JobFinalized")
        .withArgs(jobId, employer.address, worker.address, Status.PAID, CompletionType.NORMAL, worker.address, wage, employer.address);
      await expect(tx).to.changeTokenBalances(
        ethers,
        token,
        [worker.address, employer.address, escrowAddress],
        [wage, 0n, -wage],
      );

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.PAID);
      expect(job.completionType).to.equal(CompletionType.NORMAL);
      expect(job.worker).to.equal(worker.address);
    });

    it("start boundary: fails before work starts, during work and at workEnd - 1; succeeds at workEnd", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart, workEnd } = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(employer).approveCompletion(jobId))
        .to.be.revertedWithCustomError(escrow, "WorkNotEnded")
        .withArgs(jobId);
      await atTimestamp(workStart);
      await expect(escrow.connect(employer).approveCompletion(jobId)).to.be.revertedWithCustomError(
        escrow,
        "WorkNotEnded",
      );
      await atTimestamp(workEnd - 1n);
      await expect(escrow.connect(employer).approveCompletion(jobId)).to.be.revertedWithCustomError(
        escrow,
        "WorkNotEnded",
      );
      await atTimestamp(workEnd);
      await expect(escrow.connect(employer).approveCompletion(jobId)).to.emit(escrow, "JobFinalized");
    });

    it("end boundary: succeeds at deadline - 1, fails at deadline", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);

      await atTimestamp(deadlineOf(a) - 1n);
      await expect(escrow.connect(employer).approveCompletion(a.jobId)).to.emit(escrow, "JobFinalized");

      await atTimestamp(deadlineOf(b));
      await expect(escrow.connect(employer).approveCompletion(b.jobId))
        .to.be.revertedWithCustomError(escrow, "DeadlinePassed")
        .withArgs(b.jobId);
    });

    it("can only be called by the job's employer", async function () {
      const { escrow, admin, employer, employer2, worker, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workEnd } = await createHiredJob(escrow, employer, worker);
      await networkHelpers.time.increaseTo(workEnd);

      for (const caller of [worker, employer2, outsider, admin]) {
        await expect(escrow.connect(caller).approveCompletion(jobId))
          .to.be.revertedWithCustomError(escrow, "NotJobEmployer")
          .withArgs(jobId);
      }
    });

    it("requires HIRED (not FUNDED or OFFERED)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const funded = await createJob(escrow, employer);
      const offered = await createOfferedJob(escrow, employer, worker);
      await networkHelpers.time.increaseTo(offered.workEnd);

      await expect(escrow.connect(employer).approveCompletion(funded.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(funded.jobId, Status.FUNDED);
      await expect(escrow.connect(employer).approveCompletion(offered.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(offered.jobId, Status.OFFERED);
    });
  });

  describe("claimPayment (now >= deadline)", function () {
    it("fails at deadline - 1 and succeeds exactly at the deadline (PAID / TIMEOUT)", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);

      await atTimestamp(deadlineOf(job) - 1n);
      await expect(escrow.connect(worker).claimPayment(job.jobId))
        .to.be.revertedWithCustomError(escrow, "DeadlineNotReached")
        .withArgs(job.jobId);

      await atTimestamp(deadlineOf(job));
      const tx = escrow.connect(worker).claimPayment(job.jobId);
      await expect(tx)
        .to.emit(escrow, "JobFinalized")
        .withArgs(job.jobId, employer.address, worker.address, Status.PAID, CompletionType.TIMEOUT, worker.address, job.wage, worker.address);
      await expect(tx).to.changeTokenBalances(ethers, token, [worker.address, escrowAddress], [job.wage, -job.wage]);
      expect((await escrow.getJob(job.jobId)).completionType).to.equal(CompletionType.TIMEOUT);
    });

    it("fails before work start, during work and at workEnd", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart, workEnd } = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(worker).claimPayment(jobId)).to.be.revertedWithCustomError(
        escrow,
        "DeadlineNotReached",
      );
      await atTimestamp(workStart);
      await expect(escrow.connect(worker).claimPayment(jobId)).to.be.revertedWithCustomError(
        escrow,
        "DeadlineNotReached",
      );
      await atTimestamp(workEnd);
      await expect(escrow.connect(worker).claimPayment(jobId)).to.be.revertedWithCustomError(
        escrow,
        "DeadlineNotReached",
      );
    });

    it("can be claimed long after the deadline (no expiry)", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);

      await networkHelpers.time.increaseTo(deadlineOf(job) + 365n * 24n * 3600n);
      await expect(escrow.connect(worker).claimPayment(job.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address],
        [job.wage],
      );
    });

    it("can only be called by the hired worker", async function () {
      const { escrow, admin, employer, worker, worker2, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await networkHelpers.time.increaseTo(deadlineOf(job));

      for (const caller of [employer, worker2, outsider, admin]) {
        await expect(escrow.connect(caller).claimPayment(job.jobId))
          .to.be.revertedWithCustomError(escrow, "NotJobWorker")
          .withArgs(job.jobId);
      }
    });

    it("an offered (never accepted) worker cannot claim", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createOfferedJob(escrow, employer, worker);
      await networkHelpers.time.increaseTo(deadlineOf(job));

      await expect(escrow.connect(worker).claimPayment(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.OFFERED);
    });
  });

  describe("no double payment", function () {
    it("after approval: second approval, claim and cancellation all fail", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await atTimestamp(job.workEnd);
      await escrow.connect(employer).approveCompletion(job.jobId);
      const workerBalance = await token.balanceOf(worker.address);

      await expect(escrow.connect(employer).approveCompletion(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.PAID);
      await atTimestamp(deadlineOf(job));
      await expect(escrow.connect(worker).claimPayment(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.PAID);
      await expect(escrow.connect(employer).cancelJob(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(employer).expireJob(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );

      expect(await token.balanceOf(worker.address)).to.equal(workerBalance);
      expect(await token.balanceOf(escrowAddress)).to.equal(0n);
      expect((await escrow.queryFilter(escrow.filters.JobFinalized(job.jobId))).length).to.equal(1);
    });

    it("after a timeout claim: second claim and a late approval fail", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await atTimestamp(deadlineOf(job));
      await escrow.connect(worker).claimPayment(job.jobId);
      const workerBalance = await token.balanceOf(worker.address);

      await expect(escrow.connect(worker).claimPayment(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.PAID);
      await expect(escrow.connect(employer).approveCompletion(job.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(job.jobId, Status.PAID);

      expect(await token.balanceOf(worker.address)).to.equal(workerBalance);
      expect((await escrow.queryFilter(escrow.filters.JobFinalized(job.jobId))).length).to.equal(1);
    });
  });

  describe("employer role revoked", function () {
    it("a revoked employer can still approve completion of a HIRED job", async function () {
      const { escrow, token, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await atTimestamp(job.workEnd);
      await expect(escrow.connect(employer).approveCompletion(job.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address],
        [job.wage],
      );
    });

    it("the worker can still claim after the deadline when the employer was revoked", async function () {
      const { escrow, token, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await atTimestamp(deadlineOf(job));
      await expect(escrow.connect(worker).claimPayment(job.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address],
        [job.wage],
      );
    });
  });
});
