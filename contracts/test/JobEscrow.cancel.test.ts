import { expect } from "chai";
import {
  atTimestamp,
  cancelNonce,
  CompletionType,
  createHiredJob,
  createJob,
  createOfferedJob,
  deadlineOf,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  Status,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: mutual cancellation after hiring", function () {
  describe("requestCancellation", function () {
    it("either party can request; the request is recorded and emitted", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(employer).requestCancellation(a.jobId))
        .to.emit(escrow, "CancellationRequested")
        .withArgs(a.jobId, employer.address, 1n);
      await expect(escrow.connect(worker).requestCancellation(b.jobId))
        .to.emit(escrow, "CancellationRequested")
        .withArgs(b.jobId, worker.address, 1n);

      expect(await escrow.pendingCancellationRequester(a.jobId)).to.equal(employer.address);
      expect(await escrow.pendingCancellationRequester(b.jobId)).to.equal(worker.address);
      expect((await escrow.getJob(a.jobId)).cancelRequester).to.equal(employer.address);
      expect((await escrow.getJob(a.jobId)).status).to.equal(Status.HIRED);
    });

    it("rejects non-parties (third party, admin, other employer, other worker)", async function () {
      const { escrow, admin, employer, employer2, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);

      for (const caller of [outsider, admin, employer2, worker2]) {
        await expect(escrow.connect(caller).requestCancellation(jobId))
          .to.be.revertedWithCustomError(escrow, "NotJobParty")
          .withArgs(jobId);
      }
    });

    it("is only possible on HIRED jobs (not FUNDED, OFFERED or closed)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const funded = await createJob(escrow, employer);
      const offered = await createOfferedJob(escrow, employer, worker);
      const closed = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(closed.jobId);
      await escrow.connect(employer).agreeCancellation(closed.jobId, await cancelNonce(escrow, closed.jobId));

      await expect(escrow.connect(employer).requestCancellation(funded.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(funded.jobId, Status.FUNDED);
      await expect(escrow.connect(worker).requestCancellation(offered.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(offered.jobId, Status.OFFERED);
      await expect(escrow.connect(employer).requestCancellation(closed.jobId))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(closed.jobId, Status.CANCELLED);
    });

    it("allows only one pending request per job (neither side can add another)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId);

      await expect(escrow.connect(worker).requestCancellation(jobId))
        .to.be.revertedWithCustomError(escrow, "CancellationAlreadyPending")
        .withArgs(jobId);
      await expect(escrow.connect(employer).requestCancellation(jobId))
        .to.be.revertedWithCustomError(escrow, "CancellationAlreadyPending")
        .withArgs(jobId);
    });

    it("has no withdraw function: the requester cannot remove its own request", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const cancellationFunctions: string[] = [];
      escrow.interface.forEachFunction((f) => {
        if (/cancellation/i.test(f.name) && !f.constant) cancellationFunctions.push(f.name);
      });
      expect(cancellationFunctions.sort()).to.deep.equal(
        ["agreeCancellation", "rejectCancellation", "requestCancellation"].sort(),
      );

      const { jobId } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(jobId);
      await expect(escrow.connect(employer).rejectCancellation(jobId, await cancelNonce(escrow, jobId))).to.be.revertedWithCustomError(
        escrow,
        "NotCancellationCounterparty",
      );
      expect(await escrow.pendingCancellationRequester(jobId)).to.equal(employer.address);
    });
  });

  describe("agreeCancellation", function () {
    it("employer agrees to the worker's request: refund to employer, CANCELLED_MUTUAL", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId);

      const tx = escrow.connect(employer).agreeCancellation(jobId, await cancelNonce(escrow, jobId));
      await expect(tx)
        .to.emit(escrow, "JobFinalized")
        .withArgs(jobId, employer.address, worker.address, Status.CANCELLED, CompletionType.CANCELLED_MUTUAL, employer.address, wage, employer.address);
      await expect(tx).to.changeTokenBalances(
        ethers,
        token,
        [employer.address, worker.address, escrowAddress],
        [wage, 0n, -wage],
      );

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.CANCELLED);
      expect(job.completionType).to.equal(CompletionType.CANCELLED_MUTUAL);
      expect(job.worker).to.equal(worker.address); // the hire happened; it is kept for history
      expect(job.cancelRequester).to.equal(ethers.ZeroAddress);
    });

    it("worker agrees to the employer's request: refund to employer", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(jobId);

      await expect(escrow.connect(worker).agreeCancellation(jobId, await cancelNonce(escrow, jobId))).to.changeTokenBalances(
        ethers,
        token,
        [employer.address, worker.address],
        [wage, 0n],
      );
      expect((await escrow.getJob(jobId)).completionType).to.equal(CompletionType.CANCELLED_MUTUAL);
    });

    it("the requester cannot agree to its own request", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(a.jobId);
      await escrow.connect(worker).requestCancellation(b.jobId);

      await expect(escrow.connect(employer).agreeCancellation(a.jobId, await cancelNonce(escrow, a.jobId)))
        .to.be.revertedWithCustomError(escrow, "NotCancellationCounterparty")
        .withArgs(a.jobId);
      await expect(escrow.connect(worker).agreeCancellation(b.jobId, await cancelNonce(escrow, b.jobId)))
        .to.be.revertedWithCustomError(escrow, "NotCancellationCounterparty")
        .withArgs(b.jobId);
    });

    it("non-parties cannot agree or reject", async function () {
      const { escrow, admin, employer, employer2, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId);

      for (const caller of [outsider, admin, employer2, worker2]) {
        await expect(escrow.connect(caller).agreeCancellation(jobId, await cancelNonce(escrow, jobId))).to.be.revertedWithCustomError(
          escrow,
          "NotJobParty",
        );
        await expect(escrow.connect(caller).rejectCancellation(jobId, await cancelNonce(escrow, jobId))).to.be.revertedWithCustomError(
          escrow,
          "NotJobParty",
        );
      }
    });

    it("fails when there is no pending request", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(employer).agreeCancellation(jobId, await cancelNonce(escrow, jobId)))
        .to.be.revertedWithCustomError(escrow, "NoPendingCancellation")
        .withArgs(jobId);
      await expect(escrow.connect(worker).rejectCancellation(jobId, await cancelNonce(escrow, jobId)))
        .to.be.revertedWithCustomError(escrow, "NoPendingCancellation")
        .withArgs(jobId);
    });
  });

  describe("rejectCancellation and re-request", function () {
    it("rejection keeps the job HIRED and clears the request", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(jobId);

      await expect(escrow.connect(worker).rejectCancellation(jobId, await cancelNonce(escrow, jobId)))
        .to.emit(escrow, "CancellationRejected")
        .withArgs(jobId, employer.address, worker.address, 1n);

      const job = await escrow.getJob(jobId);
      expect(job.status).to.equal(Status.HIRED);
      expect(job.worker).to.equal(worker.address);
      expect(await escrow.pendingCancellationRequester(jobId)).to.equal(ethers.ZeroAddress);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
    });

    it("allows unlimited re-requests by either side after rejection", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);

      const rounds: Array<[typeof employer, typeof worker]> = [
        [employer, worker],
        [employer, worker], // same side again
        [worker, employer], // other side
        [worker, employer],
        [employer, worker],
      ];
      for (const [requester, responder] of rounds) {
        await expect(escrow.connect(requester).requestCancellation(jobId)).to.emit(escrow, "CancellationRequested");
        await expect(escrow.connect(responder).rejectCancellation(jobId, await cancelNonce(escrow, jobId))).to.emit(escrow, "CancellationRejected");
      }

      // a later request can still be agreed
      await escrow.connect(worker).requestCancellation(jobId);
      await expect(escrow.connect(employer).agreeCancellation(jobId, await cancelNonce(escrow, jobId))).to.emit(escrow, "JobFinalized");
    });
  });

  describe("request versioning (nonce)", function () {
    it("increments the nonce on every new request and includes it in events", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);
      expect(await cancelNonce(escrow, jobId)).to.equal(0n);

      await expect(escrow.connect(worker).requestCancellation(jobId))
        .to.emit(escrow, "CancellationRequested")
        .withArgs(jobId, worker.address, 1n);
      await expect(escrow.connect(employer).rejectCancellation(jobId, 1n))
        .to.emit(escrow, "CancellationRejected")
        .withArgs(jobId, worker.address, employer.address, 1n);
      await expect(escrow.connect(employer).requestCancellation(jobId))
        .to.emit(escrow, "CancellationRequested")
        .withArgs(jobId, employer.address, 2n);
      expect(await cancelNonce(escrow, jobId)).to.equal(2n);
    });

    it("an agreement meant for an earlier request does not apply to a newer request", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);

      await escrow.connect(worker).requestCancellation(jobId); // nonce 1
      await escrow.connect(employer).rejectCancellation(jobId, 1n);
      await escrow.connect(worker).requestCancellation(jobId); // nonce 2

      await expect(escrow.connect(employer).agreeCancellation(jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "CancellationNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.HIRED);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);

      await expect(escrow.connect(employer).agreeCancellation(jobId, 2n)).to.emit(escrow, "JobFinalized");
    });

    it("a rejection meant for an earlier request does not apply to a newer request", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);

      await escrow.connect(employer).requestCancellation(jobId); // nonce 1
      await escrow.connect(worker).rejectCancellation(jobId, 1n);
      await escrow.connect(worker).requestCancellation(jobId); // nonce 2, by the other side

      await expect(escrow.connect(employer).rejectCancellation(jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "CancellationNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      expect(await escrow.pendingCancellationRequester(jobId)).to.equal(worker.address);
    });

    it("rejects zero and future nonces", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId); // nonce 1

      for (const bad of [0n, 2n, 99n]) {
        await expect(escrow.connect(employer).agreeCancellation(jobId, bad))
          .to.be.revertedWithCustomError(escrow, "CancellationNonceMismatch")
          .withArgs(jobId, 1n, bad);
        await expect(escrow.connect(employer).rejectCancellation(jobId, bad))
          .to.be.revertedWithCustomError(escrow, "CancellationNonceMismatch")
          .withArgs(jobId, 1n, bad);
      }
    });

    it("keeps the nonce after the job is closed (history) while clearing the requester", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId);
      await escrow.connect(employer).rejectCancellation(jobId, 1n);
      await escrow.connect(employer).requestCancellation(jobId);
      await escrow.connect(worker).agreeCancellation(jobId, 2n);

      const job = await escrow.getJob(jobId);
      expect(job.cancelNonce).to.equal(2n);
      expect(job.cancelRequester).to.equal(ethers.ZeroAddress);
    });
  });

  describe("work start boundary (now < workStart only)", function () {
    it("request succeeds at workStart - 1 and fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(worker).requestCancellation(a.jobId)).to.emit(escrow, "CancellationRequested");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(worker).requestCancellation(b.jobId))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("agree succeeds at workStart - 1 and fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(a.jobId);
      await escrow.connect(worker).requestCancellation(b.jobId);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(employer).agreeCancellation(a.jobId, await cancelNonce(escrow, a.jobId))).to.emit(escrow, "JobFinalized");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer).agreeCancellation(b.jobId, await cancelNonce(escrow, b.jobId)))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("reject succeeds at workStart - 1 and fails at workStart", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createHiredJob(escrow, employer, worker);
      const b = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(a.jobId);
      await escrow.connect(employer).requestCancellation(b.jobId);

      await atTimestamp(a.workStart - 1n);
      await expect(escrow.connect(worker).rejectCancellation(a.jobId, await cancelNonce(escrow, a.jobId))).to.emit(escrow, "CancellationRejected");

      await atTimestamp(b.workStart);
      await expect(escrow.connect(worker).rejectCancellation(b.jobId, await cancelNonce(escrow, b.jobId)))
        .to.be.revertedWithCustomError(escrow, "WorkAlreadyStarted")
        .withArgs(b.jobId);
    });

    it("an unanswered request becomes void at workStart and the job stays HIRED", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workStart } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(jobId);

      await networkHelpers.time.increaseTo(workStart);
      expect(await escrow.pendingCancellationRequester(jobId)).to.equal(ethers.ZeroAddress);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.HIRED);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
    });
  });

  describe("an unanswered request does not affect the payment flow", function () {
    it("employer can still approve completion after an unanswered request", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage, workEnd } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(employer).requestCancellation(jobId);

      await atTimestamp(workEnd);
      await expect(escrow.connect(employer).approveCompletion(jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address],
        [wage],
      );
      const job = await escrow.getJob(jobId);
      expect(job.completionType).to.equal(CompletionType.NORMAL);
      expect(job.cancelRequester).to.equal(ethers.ZeroAddress);
    });

    it("worker can still claim after the deadline following an unanswered request", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(job.jobId);

      await atTimestamp(deadlineOf(job));
      await expect(escrow.connect(worker).claimPayment(job.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address],
        [job.wage],
      );
      expect((await escrow.getJob(job.jobId)).completionType).to.equal(CompletionType.TIMEOUT);
    });
  });

  describe("employer role revoked", function () {
    it("request, reject and agree still work for an already HIRED job", async function () {
      const { escrow, token, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createHiredJob(escrow, employer, worker);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await escrow.connect(employer).requestCancellation(jobId);
      await escrow.connect(worker).rejectCancellation(jobId, await cancelNonce(escrow, jobId));
      await escrow.connect(worker).requestCancellation(jobId);
      await expect(escrow.connect(employer).agreeCancellation(jobId, await cancelNonce(escrow, jobId))).to.changeTokenBalances(
        ethers,
        token,
        [employer.address],
        [wage],
      );
    });
  });

  describe("after a mutual cancellation", function () {
    it("no further payment or cancellation is possible and JobFinalized is emitted once", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);
      await escrow.connect(worker).requestCancellation(job.jobId);
      await escrow.connect(employer).agreeCancellation(job.jobId, await cancelNonce(escrow, job.jobId));

      await expect(escrow.connect(worker).requestCancellation(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await atTimestamp(job.workEnd);
      await expect(escrow.connect(employer).approveCompletion(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await atTimestamp(deadlineOf(job));
      await expect(escrow.connect(worker).claimPayment(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );

      expect((await escrow.queryFilter(escrow.filters.JobFinalized(job.jobId))).length).to.equal(1);
    });
  });
});
