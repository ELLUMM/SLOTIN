import { expect } from "chai";
import {
  atTimestamp,
  createHiredJob,
  createJob,
  createOfferedJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  Status,
  TERMS_HASH,
  WorkCategory,
} from "./helpers/jobEscrow.js";

const OTHER_TERMS = ethers.id("slotin other terms");

/**
 * Hiring agreement evidence: the worker's acceptance names the terms hash recorded at job creation,
 * so a successful acceptHire proves the worker accepted exactly those terms (and that offer nonce).
 */
describe("JobEscrow: work terms hash in hiring acceptance", function () {
  describe("acceptHire(jobId, nonce, termsHash)", function () {
    it("succeeds with the recorded terms hash and emits it in WorkerHired", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker, { termsHash: OTHER_TERMS });

      await expect(escrow.connect(worker).acceptHire(jobId, 1n, OTHER_TERMS))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker.address, 1n, OTHER_TERMS);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.HIRED);
    });

    it("rejects a different, zero or other job's terms hash with TermsHashMismatch and changes nothing", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker, { termsHash: TERMS_HASH });
      const b = await createOfferedJob(escrow, employer, worker, { termsHash: OTHER_TERMS });

      for (const wrong of [OTHER_TERMS, ethers.ZeroHash, ethers.id("tampered terms")]) {
        await expect(escrow.connect(worker).acceptHire(a.jobId, 1n, wrong))
          .to.be.revertedWithCustomError(escrow, "TermsHashMismatch")
          .withArgs(a.jobId, TERMS_HASH, wrong);
      }
      // job b's hash cannot be used to accept job a, and vice versa
      await expect(escrow.connect(worker).acceptHire(b.jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "TermsHashMismatch")
        .withArgs(b.jobId, OTHER_TERMS, TERMS_HASH);

      const job = await escrow.getJob(a.jobId);
      expect([job.status, job.worker, job.offerNonce, job.termsHash]).to.deep.equal([
        Status.OFFERED,
        worker.address,
        1n,
        TERMS_HASH,
      ]);
      await expect(escrow.connect(worker).acceptHire(a.jobId, 1n, TERMS_HASH)).to.emit(escrow, "WorkerHired");
    });

    it("applies the offer nonce and the terms hash together (nonce checked first)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker); // offer 1
      await escrow.connect(employer).withdrawOffer(jobId, 1n);
      await escrow.connect(employer).hireWorker(jobId, worker.address); // offer 2, same worker

      // stale nonce: rejected whatever the hash
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      await expect(escrow.connect(worker).acceptHire(jobId, 1n, OTHER_TERMS))
        .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      // current nonce, wrong hash
      await expect(escrow.connect(worker).acceptHire(jobId, 2n, OTHER_TERMS))
        .to.be.revertedWithCustomError(escrow, "TermsHashMismatch")
        .withArgs(jobId, TERMS_HASH, OTHER_TERMS);
      // both current
      await expect(escrow.connect(worker).acceptHire(jobId, 2n, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker.address, 2n, TERMS_HASH);
    });

    it("keeps the existing checks around it: status, caller and work start before, employer role after", async function () {
      const { escrow, admin, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createOfferedJob(escrow, employer, worker);
      const funded = await createJob(escrow, employer);

      await expect(escrow.connect(worker).acceptHire(funded.jobId, 0n, OTHER_TERMS)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(worker2).acceptHire(a.jobId, 1n, OTHER_TERMS)).to.be.revertedWithCustomError(
        escrow,
        "NotOfferedWorker",
      );

      await escrow.connect(admin).revokeEmployer(employer.address);
      await expect(escrow.connect(worker).acceptHire(a.jobId, 1n, OTHER_TERMS)).to.be.revertedWithCustomError(
        escrow,
        "TermsHashMismatch",
      );
      await expect(escrow.connect(worker).acceptHire(a.jobId, 1n, TERMS_HASH))
        .to.be.revertedWithCustomError(escrow, "NotEmployer")
        .withArgs(employer.address);

      await atTimestamp(b.workStart);
      await expect(escrow.connect(worker).acceptHire(b.jobId, 1n, OTHER_TERMS)).to.be.revertedWithCustomError(
        escrow,
        "WorkAlreadyStarted",
      );
    });
  });

  describe("immutability and linkage", function () {
    it("termsHash and workCategoryCode never change across offers, acceptance and finalization", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workEnd } = await createOfferedJob(escrow, employer, worker2, {
        workCategoryCode: WorkCategory.CONVENIENCE_STORE,
        termsHash: OTHER_TERMS,
      });
      const fixed = async () => {
        const job = await escrow.getJob(jobId);
        return [job.workCategoryCode, job.termsHash];
      };
      const expected = [WorkCategory.CONVENIENCE_STORE, OTHER_TERMS];

      await escrow.connect(worker2).rejectOffer(jobId, 1n);
      expect(await fixed()).to.deep.equal(expected);
      await escrow.connect(employer).hireWorker(jobId, worker.address);
      await escrow.connect(worker).acceptHire(jobId, 2n, OTHER_TERMS);
      expect(await fixed()).to.deep.equal(expected);
      await atTimestamp(workEnd);
      await escrow.connect(employer).approveCompletion(jobId);
      expect(await fixed()).to.deep.equal(expected);
    });

    it("links creation, offer and acceptance through events: same terms hash, same offer nonce", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createHiredJob(escrow, employer, worker, {
        workCategoryCode: WorkCategory.RESTAURANT_HALL,
        termsHash: OTHER_TERMS,
      });

      const [created] = await escrow.queryFilter(escrow.filters.JobCreated(jobId));
      const [offered] = await escrow.queryFilter(escrow.filters.WorkerOffered(jobId));
      const [hired] = await escrow.queryFilter(escrow.filters.WorkerHired(jobId));
      expect(created.args.workCategoryCode).to.equal(WorkCategory.RESTAURANT_HALL);
      expect(hired.args.termsHash).to.equal(created.args.termsHash);
      expect(hired.args.termsHash).to.equal((await escrow.getJob(jobId)).termsHash);
      expect(hired.args.nonce).to.equal(offered.args.nonce);
      expect([hired.args.employer, hired.args.worker]).to.deep.equal([offered.args.employer, offered.args.worker]);
    });
  });
});
