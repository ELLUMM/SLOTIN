import { expect } from "chai";
import {
  atTimestamp,
  cancelNonce,
  createDisputedJob,
  createHiredJob,
  createJob,
  createOfferedJob,
  deadlineOf,
  deployEscrowFixture,
  ethers,
  lockedSum,
  networkHelpers,
  schedule,
  SettlementOutcome,
  Status,
  TERMS_HASH,
  WAGE,
  WorkCategory,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: fund conservation, isolation and reentrancy", function () {
  describe("invariant: balance >= sum of unsettled deposits", function () {
    it("balance equals the unsettled sum at every step of a normal-only flow (all close paths)", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker, worker2 } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const expectEqual = async () => {
        expect(await token.balanceOf(escrowAddress)).to.equal(await lockedSum(escrow));
      };

      await expectEqual(); // empty
      const cancelled = await createJob(escrow, employer, { wage: WAGE });
      await expectEqual();
      const expired = await createOfferedJob(escrow, employer2, worker, { wage: WAGE * 2n });
      await expectEqual();
      const mutual = await createHiredJob(escrow, employer, worker2, { wage: WAGE * 3n });
      await expectEqual();
      const approved = await createHiredJob(escrow, employer2, worker, { wage: 7n });
      await expectEqual();
      const claimed = await createHiredJob(escrow, employer, worker, { wage: WAGE + 1n });
      await expectEqual();
      const stillOpen = await createJob(escrow, employer2, { wage: 11n, startInHours: 24n * 30n });
      await expectEqual();

      await escrow.connect(employer).cancelJob(cancelled.jobId);
      await expectEqual();
      await escrow.connect(worker2).requestCancellation(mutual.jobId);
      await expectEqual();
      await escrow.connect(employer).agreeCancellation(mutual.jobId, await cancelNonce(escrow, mutual.jobId));
      await expectEqual();

      await atTimestamp(expired.workStart);
      await escrow.connect(employer2).expireJob(expired.jobId);
      await expectEqual();

      await networkHelpers.time.increaseTo(approved.workEnd);
      await escrow.connect(employer2).approveCompletion(approved.jobId);
      await expectEqual();

      await networkHelpers.time.increaseTo(deadlineOf(claimed));
      await escrow.connect(worker).claimPayment(claimed.jobId);
      await expectEqual();

      expect(await lockedSum(escrow)).to.equal(stillOpen.wage);
    });

    it("tokens sent directly to the escrow keep balance >= sum and do not disturb any close path", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker, worker2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const donation = ethers.parseUnits("500", 18);
      const checkAtLeast = async () => {
        expect((await token.balanceOf(escrowAddress)) >= (await lockedSum(escrow))).to.equal(true);
      };

      // Direct transfer before any job exists
      await token.connect(outsider).faucet();
      await token.connect(outsider).transfer(escrowAddress, donation);
      expect(await lockedSum(escrow)).to.equal(0n);

      // Deposit check measures only this transaction's increase, so creation still works
      const a = await createJob(escrow, employer, { wage: WAGE });
      const b = await createJob(escrow, employer2, { wage: WAGE * 2n });
      const c = await createHiredJob(escrow, employer, worker, { wage: WAGE * 3n });
      const d = await createHiredJob(escrow, employer2, worker2, { wage: WAGE * 4n });
      const e = await createHiredJob(escrow, employer, worker2, { wage: 5n });
      await checkAtLeast();

      // Each close path moves exactly that job's wage, never the donated surplus
      await expect(escrow.connect(employer).cancelJob(a.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [employer.address, escrowAddress],
        [a.wage, -a.wage],
      );
      await escrow.connect(employer).requestCancellation(e.jobId);
      await expect(escrow.connect(worker2).agreeCancellation(e.jobId, await cancelNonce(escrow, e.jobId))).to.changeTokenBalances(
        ethers,
        token,
        [employer.address, escrowAddress],
        [e.wage, -e.wage],
      );

      await token.connect(outsider).transfer(escrowAddress, 1n); // another donation mid-flow
      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer2).expireJob(b.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [employer2.address, escrowAddress],
        [b.wage, -b.wage],
      );
      await checkAtLeast();

      await networkHelpers.time.increaseTo(c.workEnd);
      await expect(escrow.connect(employer).approveCompletion(c.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address, escrowAddress],
        [c.wage, -c.wage],
      );
      await networkHelpers.time.increaseTo(deadlineOf(d));
      await expect(escrow.connect(worker2).claimPayment(d.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [worker2.address, escrowAddress],
        [d.wage, -d.wage],
      );

      // All jobs closed: surplus remains (there is no sweep / admin withdrawal path)
      expect(await lockedSum(escrow)).to.equal(0n);
      expect(await token.balanceOf(escrowAddress)).to.equal(donation + 1n);
    });
  });

  describe("invariant with disputes and settlements", function () {
    it("balance equals the unsettled sum through dispute, settlement (pay / refund) and an unresolved dispute", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker, worker2 } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const expectEqual = async () => {
        expect(await token.balanceOf(escrowAddress)).to.equal(await lockedSum(escrow));
      };

      const paid = await createHiredJob(escrow, employer, worker, { wage: WAGE });
      const refunded = await createHiredJob(escrow, employer2, worker2, { wage: WAGE * 2n });
      const unresolved = await createHiredJob(escrow, employer, worker2, { wage: WAGE * 3n });
      await expectEqual();

      await networkHelpers.time.increaseTo(paid.workStart > unresolved.workStart ? paid.workStart : unresolved.workStart);
      for (const [e, j] of [[employer, paid], [employer2, refunded], [employer, unresolved]] as const) {
        await escrow.connect(e).raiseDispute(j.jobId);
        await expectEqual(); // DISPUTED funds still counted as locked
      }

      await escrow.connect(worker).proposeSettlement(paid.jobId, SettlementOutcome.PAY_WORKER);
      await expectEqual(); // a proposal moves nothing
      await escrow.connect(employer).agreeSettlement(paid.jobId, 1n, SettlementOutcome.PAY_WORKER);
      await expectEqual();

      await escrow.connect(employer2).proposeSettlement(refunded.jobId, SettlementOutcome.REFUND_EMPLOYER);
      await escrow.connect(worker2).agreeSettlement(refunded.jobId, 1n, SettlementOutcome.REFUND_EMPLOYER);
      await expectEqual();

      expect(await lockedSum(escrow)).to.equal(unresolved.wage); // unresolved dispute stays frozen
    });

    it("tokens sent directly to the escrow do not disturb settlements; each moves exactly its wage", async function () {
      const { escrow, token, escrowAddress, employer, worker, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createDisputedJob(escrow, employer, worker, { wage: WAGE });
      const b = await createDisputedJob(escrow, employer, worker, { wage: WAGE * 2n });
      await token.connect(outsider).faucet();
      await token.connect(outsider).transfer(escrowAddress, 999n);

      await escrow.connect(employer).proposeSettlement(a.jobId, SettlementOutcome.PAY_WORKER);
      await expect(escrow.connect(worker).agreeSettlement(a.jobId, 1n, SettlementOutcome.PAY_WORKER)).to.changeTokenBalances(
        ethers,
        token,
        [worker.address, escrowAddress],
        [a.wage, -a.wage],
      );
      await escrow.connect(worker).proposeSettlement(b.jobId, SettlementOutcome.REFUND_EMPLOYER);
      await expect(
        escrow.connect(employer).agreeSettlement(b.jobId, 1n, SettlementOutcome.REFUND_EMPLOYER),
      ).to.changeTokenBalances(ethers, token, [employer.address, escrowAddress], [b.wage, -b.wage]);

      expect(await lockedSum(escrow)).to.equal(0n);
      expect(await token.balanceOf(escrowAddress)).to.equal(999n);
    });

    it("settling one disputed job does not affect another disputed job", async function () {
      const { escrow, employer, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createDisputedJob(escrow, employer, worker);
      const b = await createDisputedJob(escrow, employer, worker2, { wage: WAGE * 5n });
      await escrow.connect(worker2).proposeSettlement(b.jobId, SettlementOutcome.PAY_WORKER);
      const before = await escrow.getJob(b.jobId);

      await escrow.connect(worker).proposeSettlement(a.jobId, SettlementOutcome.PAY_WORKER);
      await escrow.connect(employer).agreeSettlement(a.jobId, 1n, SettlementOutcome.PAY_WORKER);

      const after = await escrow.getJob(b.jobId);
      expect(after.status).to.equal(Status.DISPUTED);
      expect([after.proposer, after.settlementNonce, after.proposedOutcome, after.wage]).to.deep.equal([
        before.proposer,
        before.settlementNonce,
        before.proposedOutcome,
        before.wage,
      ]);
    });
  });

  describe("isolation between jobs", function () {
    it("closing one job does not change another job's record or funds", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker, worker2 } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker, { wage: WAGE });
      const b = await createHiredJob(escrow, employer2, worker, { wage: WAGE * 4n });
      const c = await createHiredJob(escrow, employer, worker2, { wage: WAGE * 2n });
      const before = await escrow.getJob(b.jobId);

      await escrow.connect(employer).cancelJob(a.jobId);
      await networkHelpers.time.increaseTo(c.workEnd);
      await escrow.connect(employer).approveCompletion(c.jobId);

      const after = await escrow.getJob(b.jobId);
      expect(after.status).to.equal(before.status);
      expect(after.worker).to.equal(before.worker);
      expect(after.wage).to.equal(before.wage);
      expect(await token.balanceOf(escrowAddress)).to.equal(b.wage);
    });

    it("an employer or worker cannot act on another party's job", async function () {
      const { escrow, employer, employer2, worker, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      const job = await createHiredJob(escrow, employer, worker);

      await expect(escrow.connect(employer2).requestCancellation(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "NotJobParty",
      );
      await expect(escrow.connect(worker2).requestCancellation(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "NotJobParty",
      );
      await networkHelpers.time.increaseTo(job.workEnd);
      await expect(escrow.connect(employer2).approveCompletion(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "NotJobEmployer",
      );
      await networkHelpers.time.increaseTo(deadlineOf(job));
      await expect(escrow.connect(worker2).claimPayment(job.jobId)).to.be.revertedWithCustomError(
        escrow,
        "NotJobWorker",
      );
      expect((await escrow.getJob(job.jobId)).status).to.equal(Status.HIRED);
    });
  });

  describe("reentrancy (test-only hostile token + attacker contract)", function () {
    const reentrancySelector = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);

    async function hostileFixture() {
      const { admin, employer, worker, forwarderAddress } = await deployEscrowFixture();
      const hostile = await ethers.deployContract("HostileToken");
      const escrow = await ethers.deployContract("JobEscrow", [await hostile.getAddress(), forwarderAddress]);
      const escrowAddress = await escrow.getAddress();
      const attacker = await ethers.deployContract("ReentrancyAttacker", [escrowAddress, await hostile.getAddress()]);
      const attackerAddress = await attacker.getAddress();
      const iface = escrow.interface;

      // EOA employer funds jobs for the attacker acting as worker
      await escrow.connect(admin).grantEmployer(employer.address);
      await hostile.mint(employer.address, WAGE * 100n);
      await hostile.connect(employer).approve(escrowAddress, ethers.MaxUint256);

      // Attacker contract also acts as an employer
      await escrow.connect(admin).grantEmployer(attackerAddress);
      await hostile.mint(attackerAddress, WAGE * 100n);
      await attacker.approveEscrow(ethers.MaxUint256);

      return { hostile, escrow, escrowAddress, attacker, attackerAddress, iface, employer, worker };
    }

    /** Job created by the attacker as employer (hook disabled while depositing). */
    async function attackerEmployerJob(f: Awaited<ReturnType<typeof hostileFixture>>, wage = WAGE) {
      const s = await schedule();
      const jobId = await f.escrow.nextJobId();
      await f.attacker.execute(f.iface.encodeFunctionData("createJob", [wage, s.workStart, s.workEnd, WorkCategory.CAFE, TERMS_HASH]));
      return { jobId, wage, ...s };
    }

    /** Job where the attacker contract is the hired worker. */
    async function attackerWorkerJob(f: Awaited<ReturnType<typeof hostileFixture>>, wage = WAGE) {
      const s = await schedule();
      const jobId = await f.escrow.nextJobId();
      await f.escrow.connect(f.employer).createJob(wage, s.workStart, s.workEnd, WorkCategory.CAFE, TERMS_HASH);
      await f.escrow.connect(f.employer).hireWorker(jobId, f.attackerAddress);
      await f.attacker.execute(f.iface.encodeFunctionData("acceptHire", [jobId, 1n, TERMS_HASH]));
      return { jobId, wage, ...s };
    }

    async function expectBlocked(f: Awaited<ReturnType<typeof hostileFixture>>) {
      expect(await f.attacker.hookCalls()).to.equal(1n);
      expect(await f.attacker.reentrySucceeded()).to.equal(false);
      expect(await f.attacker.reentryRevertData()).to.equal(reentrancySelector);
      expect(await f.hostile.balanceOf(f.escrowAddress)).to.equal(await lockedSum(f.escrow));
    }

    it("cancelJob refund: re-entering cancelJob for the same job is blocked (no double refund)", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerEmployerJob(f);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      await f.attacker.setReentryCall(f.iface.encodeFunctionData("cancelJob", [job.jobId]));
      await f.attacker.execute(f.iface.encodeFunctionData("cancelJob", [job.jobId]));

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("cancelJob refund: re-entering to close a different job is blocked", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const a = await attackerEmployerJob(f);
      const b = await attackerEmployerJob(f, WAGE * 2n);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      await f.attacker.setReentryCall(f.iface.encodeFunctionData("cancelJob", [b.jobId]));
      await f.attacker.execute(f.iface.encodeFunctionData("cancelJob", [a.jobId]));

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(a.wage);
      expect((await f.escrow.getJob(b.jobId)).status).to.equal(Status.FUNDED);
    });

    it("expireJob refund: re-entering expireJob is blocked", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerEmployerJob(f);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      await networkHelpers.time.increaseTo(job.workStart);
      await f.attacker.setReentryCall(f.iface.encodeFunctionData("expireJob", [job.jobId]));
      await f.attacker.execute(f.iface.encodeFunctionData("expireJob", [job.jobId]));

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("agreeCancellation refund: employer contract re-entering agreeCancellation is blocked", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerEmployerJob(f);
      await f.attacker.execute(f.iface.encodeFunctionData("hireWorker", [job.jobId, f.worker.address]));
      await f.escrow.connect(f.worker).acceptHire(job.jobId, 1n, TERMS_HASH);
      await f.escrow.connect(f.worker).requestCancellation(job.jobId);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      await f.attacker.setReentryCall(f.iface.encodeFunctionData("agreeCancellation", [job.jobId, 1n]));
      await f.attacker.execute(f.iface.encodeFunctionData("agreeCancellation", [job.jobId, 1n]));

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("approveCompletion payment: worker contract re-entering claimPayment is blocked (no double pay)", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerWorkerJob(f);
      await f.hostile.setHookEnabled(true);

      const before = await f.hostile.balanceOf(f.attackerAddress);

      await networkHelpers.time.increaseTo(job.workEnd);
      await f.attacker.setReentryCall(f.iface.encodeFunctionData("claimPayment", [job.jobId]));
      await f.escrow.connect(f.employer).approveCompletion(job.jobId);

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("agreeSettlement pay: worker contract re-entering agreeSettlement is blocked", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerWorkerJob(f);
      await networkHelpers.time.increaseTo(job.workStart);
      await f.escrow.connect(f.employer).raiseDispute(job.jobId);
      await f.escrow.connect(f.employer).proposeSettlement(job.jobId, SettlementOutcome.PAY_WORKER);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      const agree = f.iface.encodeFunctionData("agreeSettlement", [job.jobId, 1n, SettlementOutcome.PAY_WORKER]);
      await f.attacker.setReentryCall(agree);
      await f.attacker.execute(agree);

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("agreeSettlement refund: employer contract re-entering agreeSettlement is blocked", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerEmployerJob(f);
      await f.attacker.execute(f.iface.encodeFunctionData("hireWorker", [job.jobId, f.worker.address]));
      await f.escrow.connect(f.worker).acceptHire(job.jobId, 1n, TERMS_HASH);
      await networkHelpers.time.increaseTo(job.workStart);
      await f.attacker.execute(f.iface.encodeFunctionData("raiseDispute", [job.jobId]));
      await f.escrow.connect(f.worker).proposeSettlement(job.jobId, SettlementOutcome.REFUND_EMPLOYER);
      await f.hostile.setHookEnabled(true);
      const before = await f.hostile.balanceOf(f.attackerAddress);

      const agree = f.iface.encodeFunctionData("agreeSettlement", [job.jobId, 1n, SettlementOutcome.REFUND_EMPLOYER]);
      await f.attacker.setReentryCall(agree);
      await f.attacker.execute(agree);

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });

    it("claimPayment payment: worker contract re-entering claimPayment is blocked (no double pay)", async function () {
      const f = await networkHelpers.loadFixture(hostileFixture);
      const job = await attackerWorkerJob(f);
      await f.hostile.setHookEnabled(true);

      const before = await f.hostile.balanceOf(f.attackerAddress);

      await networkHelpers.time.increaseTo(deadlineOf(job));
      await f.attacker.setReentryCall(f.iface.encodeFunctionData("claimPayment", [job.jobId]));
      await f.attacker.execute(f.iface.encodeFunctionData("claimPayment", [job.jobId]));

      await expectBlocked(f);
      expect((await f.hostile.balanceOf(f.attackerAddress)) - before).to.equal(job.wage);
    });
  });
});
