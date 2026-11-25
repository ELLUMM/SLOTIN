import { expect } from "chai";
import {
  atTimestamp,
  createHiredJob,
  createJob,
  createOfferedJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  offerNonce,
  Status,
  TERMS_HASH,
  WorkCategory,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: hiring (offer / accept / withdraw / reject)", function () {
  describe("hireWorker", function () {
    it("moves FUNDED to OFFERED and emits WorkerOffered", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createJob(escrow, employer);

      await expect(escrow.connect(employer).hireWorker(jobId, worker.address))
        .to.emit(escrow, "WorkerOffered")
        .withArgs(jobId, employer.address, worker.address, 1n);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.OFFERED);
      expect(job.worker).to.equal(worker.address);
    });

    it("can only be called by the job's employer", async function () {
      const { escrow, admin, employer, employer2, worker, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createJob(escrow, employer);

      for (const caller of [employer2, outsider, admin, worker]) {
        await expect(escrow.connect(caller).hireWorker(jobId, worker.address))
          .to.be.revertedWithCustomError(escrow, "NotJobEmployer")
          .withArgs(jobId);
      }
    });

    it("rejects the zero address and the employer as worker", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createJob(escrow, employer);

      await expect(escrow.connect(employer).hireWorker(jobId, ethers.ZeroAddress)).to.be.revertedWithCustomError(
        escrow,
        "InvalidWorker",
      );
      await expect(escrow.connect(employer).hireWorker(jobId, employer.address)).to.be.revertedWithCustomError(
        escrow,
        "InvalidWorker",
      );
    });

    it("rejects a second offer while one is pending", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(employer).hireWorker(jobId, worker2.address))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.OFFERED);
    });

    it("rejects unknown job ids", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      for (const id of [0n, 1n, 999n]) {
        await expect(escrow.connect(employer).hireWorker(id, worker.address))
          .to.be.revertedWithCustomError(escrow, "JobNotFound")
          .withArgs(id);
      }
    });
  });

  describe("acceptHire", function () {
    it("moves OFFERED to HIRED and emits WorkerHired", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker.address, 1n, TERMS_HASH);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.HIRED);
      expect(job.worker).to.equal(worker.address);
    });

    it("can only be called by the offered worker", async function () {
      const { escrow, admin, employer, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      for (const caller of [worker2, employer, outsider, admin]) {
        await expect(escrow.connect(caller).acceptHire(jobId, 1n, TERMS_HASH))
          .to.be.revertedWithCustomError(escrow, "NotOfferedWorker")
          .withArgs(jobId);
      }
    });

    it("cannot be called on FUNDED or already HIRED jobs", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const funded = await createJob(escrow, employer);
      await expect(escrow.connect(worker).acceptHire(funded.jobId, 0n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(funded.jobId, Status.FUNDED);

      const hired = await createHiredJob(escrow, employer, worker);
      await expect(escrow.connect(worker).acceptHire(hired.jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(hired.jobId, Status.HIRED);
    });
  });

  describe("withdrawOffer / rejectOffer", function () {
    it("employer withdraws the offer: back to FUNDED, worker cleared, can re-offer", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(employer).withdrawOffer(jobId, 1n))
        .to.emit(escrow, "OfferWithdrawn")
        .withArgs(jobId, employer.address, worker.address, 1n);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.FUNDED);
      expect(job.worker).to.equal(ethers.ZeroAddress);

      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH)).to.be.revertedWithCustomError(escrow, "InvalidStatus");
      await escrow.connect(employer).hireWorker(jobId, worker2.address);
      await expect(escrow.connect(worker2).acceptHire(jobId, 2n, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker2.address, 2n, TERMS_HASH);
    });

    it("worker rejects the offer: back to FUNDED, worker cleared, can re-offer", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(worker).rejectOffer(jobId, 1n))
        .to.emit(escrow, "OfferRejected")
        .withArgs(jobId, employer.address, worker.address, 1n);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.FUNDED);
      expect(job.worker).to.equal(ethers.ZeroAddress);

      await escrow.connect(employer).hireWorker(jobId, worker2.address);
      expect((await escrow.getJob(jobId)).worker).to.equal(worker2.address);
    });

    it("only the employer can withdraw and only the offered worker can reject", async function () {
      const { escrow, admin, employer, employer2, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      for (const caller of [worker, employer2, outsider, admin]) {
        await expect(escrow.connect(caller).withdrawOffer(jobId, 1n)).to.be.revertedWithCustomError(
          escrow,
          "NotJobEmployer",
        );
      }
      for (const caller of [worker2, employer, outsider, admin]) {
        await expect(escrow.connect(caller).rejectOffer(jobId, 1n)).to.be.revertedWithCustomError(
          escrow,
          "NotOfferedWorker",
        );
      }
    });

    it("cannot withdraw or reject when there is no pending offer (FUNDED or HIRED)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const funded = await createJob(escrow, employer);
      await expect(escrow.connect(employer).withdrawOffer(funded.jobId, 0n))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(funded.jobId, Status.FUNDED);
      await expect(escrow.connect(worker).rejectOffer(funded.jobId, 0n))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(funded.jobId, Status.FUNDED);

      const hired = await createHiredJob(escrow, employer, worker);
      await expect(escrow.connect(employer).withdrawOffer(hired.jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(hired.jobId, Status.HIRED);
      await expect(escrow.connect(worker).rejectOffer(hired.jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(hired.jobId, Status.HIRED);
    });
  });

  describe("work start boundary: offer / accept / withdraw / reject only while now < workStart", function () {
    it("hireWorker: succeeds at workStart - 1, fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createJob(escrow, employer);
      const b = await createJob(escrow, employer);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(employer).hireWorker(a.jobId, worker.address)).to.emit(escrow, "WorkerOffered");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer).hireWorker(b.jobId, worker.address))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("acceptHire: succeeds at workStart - 1, fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createOfferedJob(escrow, employer, worker);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(worker).acceptHire(a.jobId, 1n, TERMS_HASH)).to.emit(escrow, "WorkerHired");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(worker).acceptHire(b.jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("withdrawOffer: succeeds at workStart - 1, fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createOfferedJob(escrow, employer, worker);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(employer).withdrawOffer(a.jobId, 1n)).to.emit(escrow, "OfferWithdrawn");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer).withdrawOffer(b.jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("rejectOffer: succeeds at workStart - 1, fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createOfferedJob(escrow, employer, worker);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(worker).rejectOffer(a.jobId, 1n)).to.emit(escrow, "OfferRejected");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(worker).rejectOffer(b.jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });
  });

  describe("employer role revoked", function () {
    it("blocks new jobs, new offers and acceptance of a pending offer", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const funded = await createJob(escrow, employer);
      const offered = await createOfferedJob(escrow, employer, worker);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await expect(
        escrow.connect(employer).createJob(1n, funded.workStart, funded.workEnd, WorkCategory.CAFE, TERMS_HASH),
      ).to.be.revertedWithCustomError(escrow, "NotEmployer");
      await expect(escrow.connect(employer).hireWorker(funded.jobId, worker.address))
        .to.be.revertedWithCustomError(escrow, "NotEmployer")
        .withArgs(employer.address);
      await expect(escrow.connect(worker).acceptHire(offered.jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "NotEmployer")
        .withArgs(employer.address);

      // The pending offer itself is not invalidated by revocation.
      expect((await escrow.getJob(offered.jobId)).status).to.equal(Status.OFFERED);
    });

    it("still allows withdraw, reject, cancel and expire", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const toWithdraw = await createOfferedJob(escrow, employer, worker);
      const toReject = await createOfferedJob(escrow, employer, worker);
      const toCancel = await createOfferedJob(escrow, employer, worker);
      const toExpire = await createJob(escrow, employer);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await expect(escrow.connect(employer).withdrawOffer(toWithdraw.jobId, 1n)).to.emit(escrow, "OfferWithdrawn");
      await expect(escrow.connect(worker).rejectOffer(toReject.jobId, 1n)).to.emit(escrow, "OfferRejected");
      await expect(escrow.connect(employer).cancelJob(toCancel.jobId)).to.emit(escrow, "JobFinalized");

      await atTimestamp(toExpire.workStart);
      await expect(escrow.connect(employer).expireJob(toExpire.jobId)).to.emit(escrow, "JobFinalized");
    });

    it("lets the worker accept the pending offer again after the role is re-granted (before workStart)", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      await escrow.connect(admin).revokeEmployer(employer.address);
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH)).to.be.revertedWithCustomError(escrow, "NotEmployer");

      await escrow.connect(admin).grantEmployer(employer.address);
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker.address, 1n, TERMS_HASH);
    });

    it("does not allow acceptance after workStart even if the role is re-granted", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createOfferedJob(escrow, employer, worker);

      await escrow.connect(admin).revokeEmployer(employer.address);
      await escrow.connect(admin).grantEmployer(employer.address);

      await atTimestamp(workStart);
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH)).to.be.revertedWithCustomError(
        escrow,
        "WorkAlreadyStarted",
      );
    });

    it("leaves already HIRED jobs untouched", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);

      await escrow.connect(admin).revokeEmployer(employer.address);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.HIRED);
      expect(job.worker).to.equal(worker.address);
      expect(job.wage).to.equal(wage);
    });
  });
});
