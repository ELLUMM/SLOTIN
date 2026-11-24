import { expect } from "chai";
import {
  atTimestamp,
  createHiredJob,
  createJob,
  createOfferedJob,
  deployEscrowFixture,
  ethers,
  lockedSum,
  networkHelpers,
  schedule,
  Status,
  WAGE,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: fund conservation, isolation and reentrancy", function () {
  describe("invariant: balance >= sum of unsettled deposits", function () {
    it("balance equals the unsettled sum at every step of a normal-only flow", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker, worker2 } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const expectEqual = async () => {
        expect(await token.balanceOf(escrowAddress)).to.equal(await lockedSum(escrow));
      };

      await expectEqual(); // empty
      const a = await createJob(escrow, employer, { wage: WAGE });
      await expectEqual();
      const b = await createOfferedJob(escrow, employer2, worker, { wage: WAGE * 2n });
      await expectEqual();
      const c = await createHiredJob(escrow, employer, worker2, { wage: WAGE * 3n });
      await expectEqual();
      const d = await createJob(escrow, employer2, { wage: 7n, startInHours: 48n });
      await expectEqual();

      await escrow.connect(employer).cancelJob(a.jobId);
      await expectEqual();
      await escrow.connect(employer2).withdrawOffer(b.jobId);
      await expectEqual();

      await atTimestamp(b.workStart);
      await escrow.connect(employer2).expireJob(b.jobId);
      await expectEqual();

      // c (HIRED) and d (FUNDED) remain locked
      expect(await lockedSum(escrow)).to.equal(c.wage + d.wage);
    });

    it("tokens sent directly to the escrow keep balance >= sum and do not disturb deposits or refunds", async function () {
      const { escrow, token, escrowAddress, employer, employer2, outsider } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const donation = ethers.parseUnits("500", 18);

      // Direct transfer before any job exists
      await token.connect(outsider).faucet();
      await token.connect(outsider).transfer(escrowAddress, donation);
      expect(await token.balanceOf(escrowAddress)).to.equal(donation);
      expect(await lockedSum(escrow)).to.equal(0n);

      // Deposit check measures only this transaction's increase, so creation still works
      const a = await createJob(escrow, employer, { wage: WAGE });
      const b = await createJob(escrow, employer2, { wage: WAGE * 2n });
      expect(await token.balanceOf(escrowAddress)).to.equal(donation + a.wage + b.wage);
      expect((await token.balanceOf(escrowAddress)) >= (await lockedSum(escrow))).to.equal(true);

      // Each job refunds exactly its own wage, never the donated surplus
      await expect(escrow.connect(employer).cancelJob(a.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [employer.address, escrowAddress],
        [a.wage, -a.wage],
      );

      await token.connect(outsider).transfer(escrowAddress, 1n); // another donation mid-flow
      await atTimestamp(b.workStart);
      await expect(escrow.connect(employer2).expireJob(b.jobId)).to.changeTokenBalances(
        ethers,
        token,
        [employer2.address, escrowAddress],
        [b.wage, -b.wage],
      );

      // All jobs closed: surplus remains (there is no sweep / admin withdrawal path)
      expect(await lockedSum(escrow)).to.equal(0n);
      expect(await token.balanceOf(escrowAddress)).to.equal(donation + 1n);
    });
  });

  describe("isolation between jobs", function () {
    it("closing one job does not change another job's record or funds", async function () {
      const { escrow, token, escrowAddress, employer, employer2, worker } =
        await networkHelpers.loadFixture(deployEscrowFixture);
      const a = await createOfferedJob(escrow, employer, worker, { wage: WAGE });
      const b = await createHiredJob(escrow, employer2, worker, { wage: WAGE * 4n });
      const before = await escrow.getJob(b.jobId);

      await escrow.connect(employer).cancelJob(a.jobId);

      const after = await escrow.getJob(b.jobId);
      expect(after.status).to.equal(before.status);
      expect(after.worker).to.equal(before.worker);
      expect(after.wage).to.equal(before.wage);
      expect(await token.balanceOf(escrowAddress)).to.equal(b.wage);
    });

    it("an employer cannot touch another employer's job", async function () {
      const { escrow, employer, employer2, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { jobId, workStart } = await createJob(escrow, employer);

      await expect(escrow.connect(employer2).cancelJob(jobId)).to.be.revertedWithCustomError(escrow, "NotJobEmployer");
      await expect(escrow.connect(employer2).hireWorker(jobId, worker.address)).to.be.revertedWithCustomError(
        escrow,
        "NotJobEmployer",
      );
      await atTimestamp(workStart);
      await expect(escrow.connect(employer2).expireJob(jobId)).to.be.revertedWithCustomError(escrow, "NotJobEmployer");
      expect((await escrow.getJob(jobId)).status).to.equal(Status.FUNDED);
    });
  });

  describe("reentrancy (test-only hostile token + attacker contract)", function () {
    async function hostileFixture() {
      const { admin } = await deployEscrowFixture();
      const hostile = await ethers.deployContract("HostileToken");
      const escrow = await ethers.deployContract("JobEscrow", [await hostile.getAddress()]);
      const escrowAddress = await escrow.getAddress();
      const attacker = await ethers.deployContract("ReentrancyAttacker", [escrowAddress, await hostile.getAddress()]);
      const attackerAddress = await attacker.getAddress();

      await escrow.connect(admin).grantEmployer(attackerAddress);
      await hostile.mint(attackerAddress, WAGE * 10n);
      await attacker.approveEscrow(ethers.MaxUint256);

      // Hook stays disabled while depositing (escrow itself has no hook).
      const s1 = await schedule();
      await attacker.createJob(WAGE, s1.workStart, s1.workEnd); // job 1
      await attacker.createJob(WAGE * 2n, s1.workStart, s1.workEnd); // job 2
      await hostile.setHookEnabled(true);

      return { hostile, escrow, escrowAddress, attacker, attackerAddress, workStart: s1.workStart };
    }

    const ATTACK_CANCEL = 1n;
    const ATTACK_EXPIRE = 2n;
    const reentrancySelector = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);

    it("blocks re-entering cancelJob for the same job during the refund (no double refund)", async function () {
      const { hostile, escrow, escrowAddress, attacker, attackerAddress } =
        await networkHelpers.loadFixture(hostileFixture);
      const before = await hostile.balanceOf(attackerAddress);

      await attacker.setAttack(ATTACK_CANCEL, 1n);
      await attacker.cancelJob(1n);

      expect(await attacker.hookCalls()).to.equal(1n);
      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await attacker.reentryRevertData()).to.equal(reentrancySelector);
      expect((await hostile.balanceOf(attackerAddress)) - before).to.equal(WAGE); // refunded once
      expect((await escrow.getJob(1n)).status).to.equal(Status.CANCELLED);
      expect(await hostile.balanceOf(escrowAddress)).to.equal(await lockedSum(escrow));
    });

    it("blocks re-entering to close a different job in the same call", async function () {
      const { hostile, escrow, escrowAddress, attacker, attackerAddress } =
        await networkHelpers.loadFixture(hostileFixture);
      const before = await hostile.balanceOf(attackerAddress);

      await attacker.setAttack(ATTACK_CANCEL, 2n);
      await attacker.cancelJob(1n);

      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await attacker.reentryRevertData()).to.equal(reentrancySelector);
      expect((await hostile.balanceOf(attackerAddress)) - before).to.equal(WAGE);
      expect((await escrow.getJob(2n)).status).to.equal(Status.FUNDED);
      expect(await hostile.balanceOf(escrowAddress)).to.equal(WAGE * 2n);
    });

    it("blocks re-entering expireJob during an expiry refund", async function () {
      const { hostile, escrow, escrowAddress, attacker, attackerAddress, workStart } =
        await networkHelpers.loadFixture(hostileFixture);
      const before = await hostile.balanceOf(attackerAddress);

      await networkHelpers.time.increaseTo(workStart);
      await attacker.setAttack(ATTACK_EXPIRE, 1n);
      await attacker.expireJob(1n);

      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await attacker.reentryRevertData()).to.equal(reentrancySelector);
      expect((await hostile.balanceOf(attackerAddress)) - before).to.equal(WAGE);
      expect(await hostile.balanceOf(escrowAddress)).to.equal(await lockedSum(escrow));
    });
  });
});
