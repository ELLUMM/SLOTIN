import { expect } from "chai";
import {
  atTimestamp,
  createJob,
  createOfferedJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  offerNonce,
  Status,
  TERMS_HASH,
} from "./helpers/jobEscrow.js";

type Fixture = Awaited<ReturnType<typeof deployEscrowFixture>>;
type Escrow = Fixture["escrow"];

const MAX_U32 = 2n ** 32n - 1n;

/** Sends the given transactions into one block, in this order (automine off), and returns their receipts. */
async function inOneBlock(sends: (() => Promise<{ hash: string }>)[]) {
  await networkHelpers.mine(); // keep timestamps sane before disabling automine
  await ethers.provider.send("evm_setAutomine", [false]);
  try {
    const txs = [];
    for (const send of sends) txs.push(await send());
    await networkHelpers.mine();
    const receipts = await Promise.all(txs.map((tx) => ethers.provider.getTransactionReceipt(tx.hash)));
    const block = receipts[0]!.blockNumber;
    receipts.forEach((r, i) => {
      expect(r!.blockNumber).to.equal(block); // same block
      expect(r!.index).to.equal(i); // mined in the order sent
    });
    return receipts.map((r) => r!);
  } finally {
    await ethers.provider.send("evm_setAutomine", [true]);
  }
}

/** Name and args of the custom error a mined, reverted transaction returned. */
async function revertOf(escrow: Escrow, txHash: string) {
  const trace = await ethers.provider.send("debug_traceTransaction", [
    txHash,
    { disableStorage: true, disableMemory: true, disableStack: true },
  ]);
  expect(trace.failed).to.equal(true);
  const data = trace.returnValue.startsWith("0x") ? trace.returnValue : `0x${trace.returnValue}`;
  const parsed = escrow.interface.parseError(data)!;
  return { name: parsed.name, args: [...parsed.args] };
}

const GAS = { gasLimit: 300_000n };

describe("JobEscrow: hiring offer versioning (offerNonce)", function () {
  describe("nonce progression", function () {
    it("starts at 0 for a new job and increments on each new offer", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createJob(escrow, employer);
      const b = await createJob(escrow, employer);
      expect(await offerNonce(escrow, a.jobId)).to.equal(0n);

      await expect(escrow.connect(employer).hireWorker(a.jobId, worker.address))
        .to.emit(escrow, "WorkerOffered")
        .withArgs(a.jobId, employer.address, worker.address, 1n);
      expect(await offerNonce(escrow, a.jobId)).to.equal(1n);

      // per job: another job's counter is independent
      expect(await offerNonce(escrow, b.jobId)).to.equal(0n);
      await expect(escrow.connect(employer).hireWorker(b.jobId, worker.address))
        .to.emit(escrow, "WorkerOffered")
        .withArgs(b.jobId, employer.address, worker.address, 1n);
    });

    it("is not reset by withdraw or reject; each re-offer increments it", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker); // offer 1

      await escrow.connect(employer).withdrawOffer(jobId, 1n);
      let job = await escrow.getJob(jobId);
      expect([job.status, job.worker, job.offerNonce]).to.deep.equal([Status.FUNDED, ethers.ZeroAddress, 1n]);

      await expect(escrow.connect(employer).hireWorker(jobId, worker2.address))
        .to.emit(escrow, "WorkerOffered")
        .withArgs(jobId, employer.address, worker2.address, 2n);

      await escrow.connect(worker2).rejectOffer(jobId, 2n);
      job = await escrow.getJob(jobId);
      expect([job.status, job.worker, job.offerNonce]).to.deep.equal([Status.FUNDED, ethers.ZeroAddress, 2n]);

      await expect(escrow.connect(employer).hireWorker(jobId, worker.address))
        .to.emit(escrow, "WorkerOffered")
        .withArgs(jobId, employer.address, worker.address, 3n);
      await expect(escrow.connect(worker).acceptHire(jobId, 3n, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(jobId, employer.address, worker.address, 3n, TERMS_HASH);
      expect(await offerNonce(escrow, jobId)).to.equal(3n); // acceptance does not change it either
    });

    it("is kept when an offered job is cancelled or expires", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const toCancel = await createOfferedJob(escrow, employer, worker);
      const toExpire = await createOfferedJob(escrow, employer, worker);

      await escrow.connect(employer).cancelJob(toCancel.jobId);
      expect(await offerNonce(escrow, toCancel.jobId)).to.equal(1n);

      await atTimestamp(toExpire.workStart);
      await escrow.connect(employer).expireJob(toExpire.jobId);
      expect(await offerNonce(escrow, toExpire.jobId)).to.equal(1n);
    });
  });

  describe("stale responses never apply to a newer offer to the same worker", function () {
    for (const closedBy of ["withdraw", "reject"] as const) {
      it(`after ${closedBy} + re-offer: accept, reject and withdraw for offer 1 all revert`, async function () {
        const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
        const { jobId } = await createOfferedJob(escrow, employer, worker); // offer 1
        if (closedBy === "withdraw") await escrow.connect(employer).withdrawOffer(jobId, 1n);
        else await escrow.connect(worker).rejectOffer(jobId, 1n);
        await escrow.connect(employer).hireWorker(jobId, worker.address); // offer 2, same worker

        await expect(escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 2n, 1n);
        await expect(escrow.connect(worker).rejectOffer(jobId, 1n))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 2n, 1n);
        await expect(escrow.connect(employer).withdrawOffer(jobId, 1n))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 2n, 1n);

        const job = await escrow.getJob(jobId);
        expect([job.status, job.worker, job.offerNonce]).to.deep.equal([Status.OFFERED, worker.address, 2n]);

        await expect(escrow.connect(worker).acceptHire(jobId, 2n, TERMS_HASH))
          .to.emit(escrow, "WorkerHired")
          .withArgs(jobId, employer.address, worker.address, 2n, TERMS_HASH);
      });
    }
  });

  describe("only the current offer's nonce is accepted", function () {
    it("rejects 0 and future nonces for accept, reject and withdraw without changing state", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker); // current nonce 1

      for (const bad of [0n, 2n, MAX_U32]) {
        await expect(escrow.connect(worker).acceptHire(jobId, bad, TERMS_HASH))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 1n, bad);
        await expect(escrow.connect(worker).rejectOffer(jobId, bad))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 1n, bad);
        await expect(escrow.connect(employer).withdrawOffer(jobId, bad))
          .to.be.revertedWithCustomError(escrow, "OfferNonceMismatch")
          .withArgs(jobId, 1n, bad);
      }
      const job = await escrow.getJob(jobId);
      expect([job.status, job.worker, job.offerNonce]).to.deep.equal([Status.OFFERED, worker.address, 1n]);
    });

    it("accepts the current nonce for accept, reject and withdraw", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const toAccept = await createOfferedJob(escrow, employer, worker);
      const toReject = await createOfferedJob(escrow, employer, worker);
      const toWithdraw = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(worker).acceptHire(toAccept.jobId, toAccept.offerNonce, TERMS_HASH))
        .to.emit(escrow, "WorkerHired")
        .withArgs(toAccept.jobId, employer.address, worker.address, 1n, TERMS_HASH);
      await expect(escrow.connect(worker).rejectOffer(toReject.jobId, toReject.offerNonce))
        .to.emit(escrow, "OfferRejected")
        .withArgs(toReject.jobId, employer.address, worker.address, 1n);
      await expect(escrow.connect(employer).withdrawOffer(toWithdraw.jobId, toWithdraw.offerNonce))
        .to.emit(escrow, "OfferWithdrawn")
        .withArgs(toWithdraw.jobId, employer.address, worker.address, 1n);

      expect((await escrow.getJob(toAccept.jobId)).status).to.equal(Status.HIRED);
      expect((await escrow.getJob(toReject.jobId)).status).to.equal(Status.FUNDED);
      expect((await escrow.getJob(toWithdraw.jobId)).status).to.equal(Status.FUNDED);
    });

    it("keeps the existing check order: status, caller and work start are checked before the nonce", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createOfferedJob(escrow, employer, worker);

      await expect(escrow.connect(worker2).acceptHire(jobId, 9n, TERMS_HASH)).to.be.revertedWithCustomError(escrow, "NotOfferedWorker");
      await expect(escrow.connect(worker).withdrawOffer(jobId, 9n)).to.be.revertedWithCustomError(escrow, "NotJobEmployer");
      await atTimestamp(workStart);
      await expect(escrow.connect(worker).acceptHire(jobId, 9n, TERMS_HASH)).to.be.revertedWithCustomError(
        escrow,
        "WorkAlreadyStarted",
      );
    });
  });

  describe("transaction ordering races (same block)", function () {
    it("stale accept mined after withdraw + re-offer to the same worker reverts with OfferNonceMismatch", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker); // offer 1

      const [withdraw, reoffer, staleAccept] = await inOneBlock([
        () => escrow.connect(employer).withdrawOffer(jobId, 1n, GAS),
        () => escrow.connect(employer).hireWorker(jobId, worker.address, GAS), // offer 2
        () => escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH, GAS), // signed for offer 1
      ]);
      expect([withdraw.status, reoffer.status, staleAccept.status]).to.deep.equal([1, 1, 0]);
      expect(await revertOf(escrow, staleAccept.hash)).to.deep.equal({ name: "OfferNonceMismatch", args: [jobId, 2n, 1n] });

      const job = await escrow.getJob(jobId);
      expect([job.status, job.worker, job.offerNonce]).to.deep.equal([Status.OFFERED, worker.address, 2n]);
    });

    it("stale reject mined after withdraw + re-offer to the same worker reverts with OfferNonceMismatch", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      const [, , staleReject] = await inOneBlock([
        () => escrow.connect(employer).withdrawOffer(jobId, 1n, GAS),
        () => escrow.connect(employer).hireWorker(jobId, worker.address, GAS),
        () => escrow.connect(worker).rejectOffer(jobId, 1n, GAS),
      ]);
      expect(staleReject.status).to.equal(0);
      expect(await revertOf(escrow, staleReject.hash)).to.deep.equal({ name: "OfferNonceMismatch", args: [jobId, 2n, 1n] });
      expect((await escrow.getJob(jobId)).status).to.equal(Status.OFFERED);
    });

    it("stale accept mined after the worker's own reject + re-offer reverts with OfferNonceMismatch", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);
      await escrow.connect(worker).rejectOffer(jobId, 1n);

      // an accept for offer 1 that was still pending elsewhere lands after offer 2
      const [reoffer, staleAccept] = await inOneBlock([
        () => escrow.connect(employer).hireWorker(jobId, worker.address, GAS),
        () => escrow.connect(worker).acceptHire(jobId, 1n, TERMS_HASH, GAS),
      ]);
      expect([reoffer.status, staleAccept.status]).to.deep.equal([1, 0]);
      expect(await revertOf(escrow, staleAccept.hash)).to.deep.equal({ name: "OfferNonceMismatch", args: [jobId, 2n, 1n] });
    });

    it("accept vs withdraw of the same offer: whichever is mined first wins, the other reverts", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker);
      const b = await createOfferedJob(escrow, employer, worker);

      // accept first
      const [acceptA, withdrawA] = await inOneBlock([
        () => escrow.connect(worker).acceptHire(a.jobId, 1n, TERMS_HASH, GAS),
        () => escrow.connect(employer).withdrawOffer(a.jobId, 1n, GAS),
      ]);
      expect([acceptA.status, withdrawA.status]).to.deep.equal([1, 0]);
      expect((await revertOf(escrow, withdrawA.hash)).name).to.equal("InvalidStatus");
      expect((await escrow.getJob(a.jobId)).status).to.equal(Status.HIRED);

      // withdraw first
      const [withdrawB, acceptB] = await inOneBlock([
        () => escrow.connect(employer).withdrawOffer(b.jobId, 1n, GAS),
        () => escrow.connect(worker).acceptHire(b.jobId, 1n, TERMS_HASH, GAS),
      ]);
      expect([withdrawB.status, acceptB.status]).to.deep.equal([1, 0]);
      expect((await revertOf(escrow, acceptB.hash)).name).to.equal("InvalidStatus");
      expect((await escrow.getJob(b.jobId)).status).to.equal(Status.FUNDED);
    });

    it("the employer's own withdraw cannot be reordered after its re-offer (account nonce order)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createOfferedJob(escrow, employer, worker);

      // worker rejects first; the employer's withdraw (sent before its re-offer) then reverts on status,
      // and the re-offer that follows it is unaffected.
      const [reject, withdraw, reoffer] = await inOneBlock([
        () => escrow.connect(worker).rejectOffer(jobId, 1n, GAS),
        () => escrow.connect(employer).withdrawOffer(jobId, 1n, GAS),
        () => escrow.connect(employer).hireWorker(jobId, worker.address, GAS),
      ]);
      expect([reject.status, withdraw.status, reoffer.status]).to.deep.equal([1, 0, 1]);
      const job = await escrow.getJob(jobId);
      expect([job.status, job.offerNonce]).to.deep.equal([Status.OFFERED, 2n]);
    });
  });
});
