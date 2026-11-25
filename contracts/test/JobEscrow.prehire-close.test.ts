import { expect } from "chai";
import {
  atTimestamp,
  CompletionType,
  createHiredJob,
  createJob,
  createOfferedJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  Status,
  TERMS_HASH,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: pre-hire closing (cancelJob / expireJob)", function () {
  describe("cancelJob (before workStart)", function () {
    it("refunds the full wage on a FUNDED job and emits JobFinalized", async function () {
      const { escrow, token, escrowAddress, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createJob(escrow, employer);

      const tx = escrow.connect(employer).cancelJob(jobId);
      await expect(tx)
        .to.emit(escrow, "JobFinalized")
        .withArgs(
          jobId,
          employer.address,
          ethers.ZeroAddress,
          Status.CANCELLED,
          CompletionType.CANCELLED_BY_EMPLOYER,
          employer.address,
          wage,
          employer.address, // actor
        );
      await expect(tx).to.changeTokenBalances(ethers, token, [employer.address, escrowAddress], [wage, -wage]);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.CANCELLED);
      expect(job.completionType).to.equal(CompletionType.CANCELLED_BY_EMPLOYER);
    });

    it("refunds an OFFERED job and clears the offered worker", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(employer).cancelJob(jobId))
        .to.emit(escrow, "JobFinalized")
        .withArgs(
          jobId,
          employer.address,
          ethers.ZeroAddress,
          Status.CANCELLED,
          CompletionType.CANCELLED_BY_EMPLOYER,
          employer.address,
          wage,
          employer.address, // actor
        );
      expect((await escrow.getJob(jobId)).worker).to.equal(ethers.ZeroAddress);
      expect(await token.balanceOf(worker.address)).to.equal(0n);
    });

    it("succeeds at workStart - 1 and fails at workStart", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createJob(escrow, employer);
      const b = await createJob(escrow, employer);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(employer).cancelJob(a.jobId)).to.emit(escrow, "JobFinalized");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer).cancelJob(b.jobId))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });
  });

  describe("expireJob (at or after workStart)", function () {
    it("fails before workStart", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createJob(escrow, employer);

      await atTimestamp(workStart - 1n);
      await expect(escrow.connect(employer).expireJob(jobId))
        .to.be.revertedWithCustomError(escrow, "WorkNotStarted")
        .withArgs(jobId);
    });

    it("refunds a FUNDED job exactly at workStart with EXPIRED", async function () {
      const { escrow, token, escrowAddress, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workStart } = await createJob(escrow, employer);

      await atTimestamp(workStart);
      const tx = escrow.connect(employer).expireJob(jobId);
      await expect(tx)
        .to.emit(escrow, "JobFinalized")
        .withArgs(jobId, employer.address, ethers.ZeroAddress, Status.CANCELLED, CompletionType.EXPIRED, employer.address, wage, employer.address);
      await expect(tx).to.changeTokenBalances(ethers, token, [employer.address, escrowAddress], [wage, -wage]);
      expect((await escrow.getJob(jobId)).completionType).to.equal(CompletionType.EXPIRED);
    });

    it("refunds an OFFERED (never accepted) job after workStart and clears the worker", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workEnd } = await createOfferedJob(escrow, employer, worker);

      await networkHelpers.time.increaseTo(workEnd + 1000n); // long after start
      await expect(escrow.connect(employer).expireJob(jobId))
        .to.emit(escrow, "JobFinalized")
        .withArgs(jobId, employer.address, ethers.ZeroAddress, Status.CANCELLED, CompletionType.EXPIRED, employer.address, wage, employer.address);
      expect((await escrow.getJob(jobId)).worker).to.equal(ethers.ZeroAddress);
      expect(await token.balanceOf(worker.address)).to.equal(0n);
    });
  });

  describe("authorization and state", function () {
    it("only the job's employer can cancel or expire", async function () {
      const { escrow, admin, employer, employer2, worker, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createJob(escrow, employer);

      for (const caller of [worker, employer2, outsider, admin]) {
        await expect(escrow.connect(caller).cancelJob(a.jobId))
          .to.be.revertedWithCustomError(escrow, "NotJobEmployer")
          .withArgs(a.jobId);
      }

      await atTimestamp(b.workStart);
      for (const caller of [worker, employer2, outsider, admin]) {
        await expect(escrow.connect(caller).expireJob(b.jobId))
          .to.be.revertedWithCustomError(escrow, "NotJobEmployer")
          .withArgs(b.jobId);
      }
    });

    it("cannot cancel or expire a HIRED job (no unilateral refund after hiring)", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workStart } = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(employer).cancelJob(jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.HIRED);

      await atTimestamp(workStart);
      await expect(escrow.connect(employer).expireJob(jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.HIRED);

      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.HIRED);
    });

    it("blocks every further action on a closed job (no double refund, no re-hiring)", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createJob(escrow, employer);
      await escrow.connect(employer).cancelJob(jobId);
      const employerBalance = await token.balanceOf(employer.address);

      await expect(escrow.connect(employer).cancelJob(jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.CANCELLED);
      await expect(escrow.connect(employer).hireWorker(jobId, worker.address))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.CANCELLED);
      await expect(escrow.connect(employer).withdrawOffer(jobId, 1n)).to.be.revertedWithCustomError(escrow, "InvalidStatus");
      await expect(escrow.connect(worker).rejectOffer(jobId, 1n)).to.be.revertedWithCustomError(escrow, "InvalidStatus");
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH)).to.be.revertedWithCustomError(escrow, "InvalidStatus");

      await atTimestamp(workStart);
      await expect(escrow.connect(employer).expireJob(jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.CANCELLED);

      expect(await token.balanceOf(employer.address)).to.equal(employerBalance);
      expect(await token.balanceOf(escrowAddress)).to.equal(0n);
    });

    it("emits JobFinalized exactly once per job", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createJob(escrow, employer);
      await escrow.connect(employer).cancelJob(jobId);
      await expect(escrow.connect(employer).cancelJob(jobId)).to.be.revert(ethers);
      await atTimestamp(workStart);
      await expect(escrow.connect(employer).expireJob(jobId)).to.be.revert(ethers);

      const logs = await escrow.queryFilter(escrow.filters.JobFinalized(jobId));
      expect(logs.length).to.equal(1);
    });

    it("rejects unknown job ids", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(escrow.connect(employer).cancelJob(0n)).to.be.revertedWithCustomError(escrow, "JobNotFound");
      await expect(escrow.connect(employer).expireJob(42n)).to.be.revertedWithCustomError(escrow, "JobNotFound");
    });
  });
});
