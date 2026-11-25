import { expect } from "chai";
import {
  CompletionType,
  createDisputedJob,
  createHiredJob,
  deployEscrowFixture,
  ethers,
  networkHelpers,
  SettlementOutcome,
  settlementNonce,
  Status,
} from "./helpers/jobEscrow.js";

const { PAY_WORKER, REFUND_EMPLOYER, NONE } = SettlementOutcome;

describe("JobEscrow: dispute settlement (propose / agree / reject / withdraw)", function () {
  describe("proposeSettlement", function () {
    it("either party can propose; recorded with nonce 1 and visible via pendingSettlement", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createDisputedJob(escrow, employer, worker);
      const b = await createDisputedJob(escrow, employer, worker);

      await expect(escrow.connect(employer).proposeSettlement(a.jobId, REFUND_EMPLOYER))
        .to.emit(escrow, "SettlementProposed")
        .withArgs(a.jobId, employer.address, 1n, REFUND_EMPLOYER);
      await expect(escrow.connect(worker).proposeSettlement(b.jobId, PAY_WORKER))
        .to.emit(escrow, "SettlementProposed")
        .withArgs(b.jobId, worker.address, 1n, PAY_WORKER);

      expect(await escrow.pendingSettlement(a.jobId)).to.deep.equal([employer.address, 1n, REFUND_EMPLOYER]);
      expect(await escrow.pendingSettlement(b.jobId)).to.deep.equal([worker.address, 1n, PAY_WORKER]);
      expect((await escrow.getJob(a.jobId)).status).to.equal(Status.DISPUTED);
    });

    it("rejects non-parties, the NONE outcome and non-DISPUTED jobs", async function () {
      const { escrow, admin, employer, employer2, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const disputed = await createDisputedJob(escrow, employer, worker);
      const hired = await createHiredJob(escrow, employer, worker);

      for (const caller of [admin, outsider, employer2, worker2]) {
        await expect(escrow.connect(caller).proposeSettlement(disputed.jobId, PAY_WORKER))
          .to.be.revertedWithCustomError(escrow, "NotJobParty")
          .withArgs(disputed.jobId);
      }
      await expect(escrow.connect(employer).proposeSettlement(disputed.jobId, NONE)).to.be.revertedWithCustomError(
        escrow,
        "InvalidOutcome",
      );
      await expect(escrow.connect(worker).proposeSettlement(hired.jobId, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(hired.jobId, Status.HIRED);
    });

    it("allows only one pending proposal per job (neither side can add another)", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);

      await expect(escrow.connect(employer).proposeSettlement(jobId, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "SettlementAlreadyPending")
        .withArgs(jobId);
      await expect(escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "SettlementAlreadyPending")
        .withArgs(jobId);
    });

    it("a proposal alone (or left unanswered) moves no funds", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
      const employerBefore = await token.balanceOf(employer.address);
      const workerBefore = await token.balanceOf(worker.address);

      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);
      await networkHelpers.time.increase(365n * 24n * 3600n);

      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
      expect(await token.balanceOf(employer.address)).to.equal(employerBefore);
      expect(await token.balanceOf(worker.address)).to.equal(workerBefore);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);
    });
  });

  describe("agreeSettlement executes immediately", function () {
    const cases = [
      { proposer: "employer", outcome: PAY_WORKER },
      { proposer: "employer", outcome: REFUND_EMPLOYER },
      { proposer: "worker", outcome: PAY_WORKER },
      { proposer: "worker", outcome: REFUND_EMPLOYER },
    ] as const;

    for (const c of cases) {
      const label = c.outcome === PAY_WORKER ? "full pay to worker" : "full refund to employer";
      it(`${c.proposer} proposes ${label}; counterparty agrees`, async function () {
        const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
        const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
        const [proposer, responder] = c.proposer === "employer" ? [employer, worker] : [worker, employer];
        const pay = c.outcome === PAY_WORKER;
        const recipient = pay ? worker : employer;
        const finalStatus = pay ? Status.PAID : Status.REFUNDED;
        const completion = pay ? CompletionType.DISPUTE_PAID : CompletionType.DISPUTE_REFUNDED;

        await escrow.connect(proposer).proposeSettlement(jobId, c.outcome);
        const tx = escrow.connect(responder).agreeSettlement(jobId, 1n, c.outcome);
        await expect(tx)
          .to.emit(escrow, "JobFinalized")
          .withArgs(jobId, employer.address, worker.address, finalStatus, completion, recipient.address, wage, responder.address);
        await expect(tx).to.changeTokenBalances(ethers, token, [recipient.address, escrowAddress], [wage, -wage]);

        const job = await escrow.getJob(jobId);
        expect(job.status).to.equal(finalStatus);
        expect(job.completionType).to.equal(completion);
        expect(await escrow.pendingSettlement(jobId)).to.deep.equal([ethers.ZeroAddress, 0n, NONE]);
      });
    }

    it("only the proposer's counterparty can agree", async function () {
      const { escrow, admin, employer, employer2, worker, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);

      await expect(escrow.connect(employer).agreeSettlement(jobId, 1n, REFUND_EMPLOYER))
        .to.be.revertedWithCustomError(escrow, "NotSettlementCounterparty")
        .withArgs(jobId);
      for (const caller of [admin, outsider, employer2]) {
        await expect(escrow.connect(caller).agreeSettlement(jobId, 1n, REFUND_EMPLOYER)).to.be.revertedWithCustomError(
          escrow,
          "NotJobParty",
        );
      }
    });

    it("agreeing to a different outcome fails and moves no funds", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);

      await expect(escrow.connect(worker).agreeSettlement(jobId, 1n, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "SettlementOutcomeMismatch")
        .withArgs(jobId, REFUND_EMPLOYER, PAY_WORKER);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);
    });

    it("fails when no proposal is pending", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);

      await expect(escrow.connect(worker).agreeSettlement(jobId, 0n, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "NoPendingSettlement")
        .withArgs(jobId);
      await expect(escrow.connect(worker).rejectSettlement(jobId, 0n)).to.be.revertedWithCustomError(
        escrow,
        "NoPendingSettlement",
      );
      await expect(escrow.connect(worker).withdrawSettlement(jobId, 0n)).to.be.revertedWithCustomError(
        escrow,
        "NoPendingSettlement",
      );
    });

    it("settlement is allowed before workEnd if both parties agree", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createDisputedJob(escrow, employer, worker); // disputed right after workStart
      expect(BigInt(await networkHelpers.time.latest()) < job.workEnd).to.equal(true);

      await escrow.connect(employer).proposeSettlement(job.jobId, REFUND_EMPLOYER);
      await expect(escrow.connect(worker).agreeSettlement(job.jobId, 1n, REFUND_EMPLOYER)).to.changeTokenBalances(
        ethers,
        token,
        [employer.address],
        [job.wage],
      );
      expect(BigInt(await networkHelpers.time.latest()) < job.workEnd).to.equal(true);
    });
  });

  describe("rejectSettlement", function () {
    it("counterparty rejects: proposal cleared, DISPUTED kept, either side may propose again", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);

      await expect(escrow.connect(worker).rejectSettlement(jobId, 1n))
        .to.emit(escrow, "SettlementRejected")
        .withArgs(jobId, employer.address, worker.address, 1n);
      expect(await escrow.pendingSettlement(jobId)).to.deep.equal([ethers.ZeroAddress, 0n, NONE]);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);

      await expect(escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER))
        .to.emit(escrow, "SettlementProposed")
        .withArgs(jobId, worker.address, 2n, PAY_WORKER);
    });

    it("the proposer and non-parties cannot reject", async function () {
      const { escrow, admin, employer, worker, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);

      await expect(escrow.connect(worker).rejectSettlement(jobId, 1n)).to.be.revertedWithCustomError(
        escrow,
        "NotSettlementCounterparty",
      );
      for (const caller of [admin, outsider]) {
        await expect(escrow.connect(caller).rejectSettlement(jobId, 1n)).to.be.revertedWithCustomError(
          escrow,
          "NotJobParty",
        );
      }
    });
  });

  describe("withdrawSettlement", function () {
    it("proposer withdraws: proposal cleared, DISPUTED kept, may propose again", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);

      await expect(escrow.connect(worker).withdrawSettlement(jobId, 1n))
        .to.emit(escrow, "SettlementWithdrawn")
        .withArgs(jobId, worker.address, 1n);
      expect(await escrow.pendingSettlement(jobId)).to.deep.equal([ethers.ZeroAddress, 0n, NONE]);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);

      await expect(escrow.connect(worker).proposeSettlement(jobId, REFUND_EMPLOYER))
        .to.emit(escrow, "SettlementProposed")
        .withArgs(jobId, worker.address, 2n, REFUND_EMPLOYER);
    });

    it("only the proposer can withdraw", async function () {
      const { escrow, admin, employer, worker, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);

      for (const caller of [worker, admin, outsider]) {
        await expect(escrow.connect(caller).withdrawSettlement(jobId, 1n))
          .to.be.revertedWithCustomError(escrow, "NotSettlementProposer")
          .withArgs(jobId);
      }
    });
  });

  describe("nonce: responses to an earlier proposal never apply to a newer one", function () {
    it("after reject + new proposal, old-nonce agree / reject / withdraw all fail", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, PAY_WORKER); // nonce 1
      await escrow.connect(worker).rejectSettlement(jobId, 1n);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER); // nonce 2 (same outcome, other proposer)

      await expect(escrow.connect(employer).agreeSettlement(jobId, 1n, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "SettlementNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      await expect(escrow.connect(employer).rejectSettlement(jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "SettlementNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      await expect(escrow.connect(worker).withdrawSettlement(jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "SettlementNonceMismatch")
        .withArgs(jobId, 2n, 1n);

      expect(await escrow.pendingSettlement(jobId)).to.deep.equal([worker.address, 2n, PAY_WORKER]);
    });

    it("after withdraw + new proposal with another outcome, the old agreement cannot execute", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, PAY_WORKER); // nonce 1
      await escrow.connect(employer).withdrawSettlement(jobId, 1n);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER); // nonce 2

      await expect(escrow.connect(worker).agreeSettlement(jobId, 1n, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "SettlementNonceMismatch")
        .withArgs(jobId, 2n, 1n);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);

      await expect(escrow.connect(worker).agreeSettlement(jobId, 2n, REFUND_EMPLOYER))
        .to.emit(escrow, "JobFinalized")
        .withArgs(jobId, employer.address, worker.address, Status.REFUNDED, CompletionType.DISPUTE_REFUNDED, employer.address, wage, worker.address);
    });

    it("allows unlimited re-proposals; nonce increases monotonically", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);

      for (let i = 1n; i <= 6n; i++) {
        const proposer = i % 2n === 1n ? employer : worker;
        const counterparty = proposer === employer ? worker : employer;
        await expect(escrow.connect(proposer).proposeSettlement(jobId, i % 3n === 0n ? PAY_WORKER : REFUND_EMPLOYER))
          .to.emit(escrow, "SettlementProposed")
          .withArgs(jobId, proposer.address, i, i % 3n === 0n ? PAY_WORKER : REFUND_EMPLOYER);
        if (i % 2n === 0n) await escrow.connect(counterparty).rejectSettlement(jobId, i);
        else await escrow.connect(proposer).withdrawSettlement(jobId, i);
      }
      expect(await settlementNonce(escrow, jobId)).to.equal(6n);
      expect((await escrow.getJob(jobId)).status).to.equal(Status.DISPUTED);
    });
  });

  describe("agree vs withdraw race: the first valid transaction on chain wins", function () {
    it("withdraw first: the later agreement fails", async function () {
      const { escrow, token, escrowAddress, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);

      await escrow.connect(worker).withdrawSettlement(jobId, 1n);
      await expect(escrow.connect(employer).agreeSettlement(jobId, 1n, PAY_WORKER))
        .to.be.revertedWithCustomError(escrow, "NoPendingSettlement")
        .withArgs(jobId);
      expect(await token.balanceOf(escrowAddress)).to.equal(wage);
    });

    it("agree first: the later withdrawal fails and the settlement stands", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);

      await escrow.connect(employer).agreeSettlement(jobId, 1n, PAY_WORKER);
      await expect(escrow.connect(worker).withdrawSettlement(jobId, 1n))
        .to.be.revertedWithCustomError(escrow, "InvalidStatus")
        .withArgs(jobId, Status.PAID);
    });

    it("both transactions in the same block: the one mined first wins, the other reverts", async function () {
      const { escrow, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);

      await networkHelpers.mine(); // keep timestamps sane before disabling automine
      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        const withdrawTx = await escrow.connect(worker).withdrawSettlement(jobId, 1n, { gasLimit: 300_000n });
        const agreeTx = await escrow.connect(employer).agreeSettlement(jobId, 1n, PAY_WORKER, { gasLimit: 300_000n });
        await networkHelpers.mine();

        const withdrawReceipt = await ethers.provider.getTransactionReceipt(withdrawTx.hash);
        const agreeReceipt = await ethers.provider.getTransactionReceipt(agreeTx.hash);
        expect(withdrawReceipt!.blockNumber).to.equal(agreeReceipt!.blockNumber); // same block
        const statuses = [withdrawReceipt!.status, agreeReceipt!.status].sort();
        expect(statuses).to.deep.equal([0, 1]); // exactly one succeeded

        const first = withdrawReceipt!.index < agreeReceipt!.index ? "withdraw" : "agree";
        const job = await escrow.getJob(jobId);
        if (first === "withdraw") {
          expect(withdrawReceipt!.status).to.equal(1);
          expect(job.status).to.equal(Status.DISPUTED);
        } else {
          expect(agreeReceipt!.status).to.equal(1);
          expect(job.status).to.equal(Status.PAID);
        }
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
    });
  });

  describe("after settlement", function () {
    it("no re-settlement, proposal, rejection or withdrawal; JobFinalized exactly once; nonce kept", async function () {
      const { escrow, token, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(employer).proposeSettlement(jobId, PAY_WORKER);
      await escrow.connect(worker).agreeSettlement(jobId, 1n, PAY_WORKER);
      const workerBalance = await token.balanceOf(worker.address);

      await expect(escrow.connect(worker).agreeSettlement(jobId, 1n, PAY_WORKER)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(worker).rejectSettlement(jobId, 1n)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(employer).withdrawSettlement(jobId, 1n)).to.be.revertedWithCustomError(
        escrow,
        "InvalidStatus",
      );
      await expect(escrow.connect(worker).claimPayment(jobId)).to.be.revertedWithCustomError(escrow, "InvalidStatus");

      expect(await token.balanceOf(worker.address)).to.equal(workerBalance);
      expect((await escrow.queryFilter(escrow.filters.JobFinalized(jobId))).length).to.equal(1);
      expect(await settlementNonce(escrow, jobId)).to.equal(1n);
    });
  });

  describe("roles", function () {
    it("a revoked employer can still propose, respond and settle", async function () {
      const { escrow, token, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, wage } = await createDisputedJob(escrow, employer, worker);
      await escrow.connect(admin).revokeEmployer(employer.address);

      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);
      await escrow.connect(employer).rejectSettlement(jobId, 1n);
      await escrow.connect(employer).proposeSettlement(jobId, REFUND_EMPLOYER);
      await expect(escrow.connect(worker).agreeSettlement(jobId, 2n, REFUND_EMPLOYER)).to.changeTokenBalances(
        ethers,
        token,
        [employer.address],
        [wage],
      );
    });

    it("the admin cannot propose, agree, reject or withdraw (no forced settlement)", async function () {
      const { escrow, admin, employer, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId } = await createDisputedJob(escrow, employer, worker);
      await expect(escrow.connect(admin).proposeSettlement(jobId, PAY_WORKER)).to.be.revertedWithCustomError(
        escrow,
        "NotJobParty",
      );
      await escrow.connect(worker).proposeSettlement(jobId, PAY_WORKER);
      await expect(escrow.connect(admin).agreeSettlement(jobId, 1n, PAY_WORKER)).to.be.revertedWithCustomError(
        escrow,
        "NotJobParty",
      );
      await expect(escrow.connect(admin).rejectSettlement(jobId, 1n)).to.be.revertedWithCustomError(
        escrow,
        "NotJobParty",
      );
      await expect(escrow.connect(admin).withdrawSettlement(jobId, 1n)).to.be.revertedWithCustomError(
        escrow,
        "NotSettlementProposer",
      );
    });
  });
});
