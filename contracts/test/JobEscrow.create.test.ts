import { expect } from "chai";
import {
  atTimestamp,
  CompletionType,
  deployEscrowFixture,
  ethers,
  HOUR,
  networkHelpers,
  schedule,
  Status,
  WAGE,
} from "./helpers/jobEscrow.js";

describe("JobEscrow: createJob (atomic deposit)", function () {
  it("creates a FUNDED job, pulls exactly the wage and emits JobCreated", async function () {
    const { escrow, token, escrowAddress, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { workStart, workEnd } = await schedule();

    await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd))
      .to.emit(escrow, "JobCreated")
      .withArgs(1n, employer.address, WAGE, workStart, workEnd);

    expect(await token.balanceOf(escrowAddress)).to.equal(WAGE);
    expect(await escrow.nextJobId()).to.equal(2n);

    const job = await escrow.getJob(1n);
    expect(job.employer).to.equal(employer.address);
    expect(job.worker).to.equal(ethers.ZeroAddress);
    expect(job.wage).to.equal(WAGE);
    expect(job.workStart).to.equal(workStart);
    expect(job.workEnd).to.equal(workEnd);
    expect(job.status).to.equal(Status.FUNDED);
    expect(job.completionType).to.equal(CompletionType.NONE);
  });

  it("moves tokens from the employer to the escrow", async function () {
    const { escrow, token, escrowAddress, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { workStart, workEnd } = await schedule();

    await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd)).to.changeTokenBalances(
      ethers,
      token,
      [employer.address, escrowAddress],
      [-WAGE, WAGE],
    );
  });

  it("returns the new job id and increments it per job", async function () {
    const { escrow, employer, employer2 } = await networkHelpers.loadFixture(deployEscrowFixture);
    const { workStart, workEnd } = await schedule();

    expect(await escrow.connect(employer).createJob.staticCall(WAGE, workStart, workEnd)).to.equal(1n);
    await escrow.connect(employer).createJob(WAGE, workStart, workEnd);
    await escrow.connect(employer2).createJob(WAGE, workStart, workEnd);

    expect((await escrow.getJob(1n)).employer).to.equal(employer.address);
    expect((await escrow.getJob(2n)).employer).to.equal(employer2.address);
    expect(await escrow.nextJobId()).to.equal(3n);
  });

  describe("employer role", function () {
    it("rejects accounts without the employer role even with tokens and allowance", async function () {
      const { escrow, token, escrowAddress, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      await token.connect(outsider).faucet();
      await token.connect(outsider).approve(escrowAddress, ethers.MaxUint256);
      const { workStart, workEnd } = await schedule();

      await expect(escrow.connect(outsider).createJob(WAGE, workStart, workEnd))
        .to.be.revertedWithCustomError(escrow, "NotEmployer")
        .withArgs(outsider.address);
    });

    it("rejects an employer whose role was revoked", async function () {
      const { escrow, admin, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      await escrow.connect(admin).revokeEmployer(employer.address);
      const { workStart, workEnd } = await schedule();

      await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd))
        .to.be.revertedWithCustomError(escrow, "NotEmployer")
        .withArgs(employer.address);
    });

    it("does not let the admin create jobs without the employer role", async function () {
      const { escrow, admin } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { workStart, workEnd } = await schedule();

      await expect(escrow.connect(admin).createJob(WAGE, workStart, workEnd)).to.be.revertedWithCustomError(
        escrow,
        "NotEmployer",
      );
    });

    it("allows the admin to grant the employer role to itself and then create jobs like any employer", async function () {
      const { escrow, token, escrowAddress, admin } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(escrow.connect(admin).grantEmployer(admin.address))
        .to.emit(escrow, "EmployerGranted")
        .withArgs(admin.address);

      await token.connect(admin).faucet();
      await token.connect(admin).approve(escrowAddress, WAGE);
      const { workStart, workEnd } = await schedule();
      await expect(escrow.connect(admin).createJob(WAGE, workStart, workEnd))
        .to.emit(escrow, "JobCreated")
        .withArgs(1n, admin.address, WAGE, workStart, workEnd);
    });
  });

  describe("input validation", function () {
    it("rejects a zero wage", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { workStart, workEnd } = await schedule();
      await expect(escrow.connect(employer).createJob(0n, workStart, workEnd)).to.be.revertedWithCustomError(
        escrow,
        "InvalidWage",
      );
    });

    it("requires workStart to be strictly in the future", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const now = BigInt(await networkHelpers.time.latest());
      const workStart = now + HOUR;
      const workEnd = workStart + HOUR;

      await atTimestamp(workStart); // now == workStart
      await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd)).to.be.revertedWithCustomError(
        escrow,
        "InvalidSchedule",
      );

      await expect(
        escrow.connect(employer).createJob(WAGE, now - HOUR, workEnd), // past start
      ).to.be.revertedWithCustomError(escrow, "InvalidSchedule");
    });

    it("accepts workStart one second in the future", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const now = BigInt(await networkHelpers.time.latest());
      const workStart = now + HOUR;

      await atTimestamp(workStart - 1n);
      await expect(escrow.connect(employer).createJob(WAGE, workStart, workStart + HOUR)).to.emit(
        escrow,
        "JobCreated",
      );
    });

    it("requires workEnd to be after workStart", async function () {
      const { escrow, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const { workStart } = await schedule();

      await expect(escrow.connect(employer).createJob(WAGE, workStart, workStart)).to.be.revertedWithCustomError(
        escrow,
        "InvalidSchedule",
      );
      await expect(
        escrow.connect(employer).createJob(WAGE, workStart, workStart - 1n),
      ).to.be.revertedWithCustomError(escrow, "InvalidSchedule");
    });
  });

  describe("deposit failures leave no job behind", function () {
    it("fails with insufficient allowance (approval alone is not a deposit)", async function () {
      const { escrow, token, escrowAddress, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      await token.connect(employer).approve(escrowAddress, WAGE - 1n);
      const { workStart, workEnd } = await schedule();

      await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd)).to.be.revertedWithCustomError(
        token,
        "ERC20InsufficientAllowance",
      );
      expect(await escrow.nextJobId()).to.equal(1n);
      expect((await escrow.getJob(1n)).status).to.equal(Status.NONE);
      expect(await token.balanceOf(escrowAddress)).to.equal(0n);
    });

    it("fails with insufficient balance", async function () {
      const { escrow, token, escrowAddress, admin, worker2 } = await networkHelpers.loadFixture(deployEscrowFixture);
      await escrow.connect(admin).grantEmployer(worker2.address); // role but no tokens
      await token.connect(worker2).approve(escrowAddress, ethers.MaxUint256);
      const { workStart, workEnd } = await schedule();

      await expect(escrow.connect(worker2).createJob(WAGE, workStart, workEnd)).to.be.revertedWithCustomError(
        token,
        "ERC20InsufficientBalance",
      );
      expect(await escrow.nextJobId()).to.equal(1n);
      expect(await token.balanceOf(escrowAddress)).to.equal(0n);
    });

    it("rejects a fee-on-transfer deposit via the balance-difference check", async function () {
      const { admin, employer } = await networkHelpers.loadFixture(deployEscrowFixture);
      const hostile = await ethers.deployContract("HostileToken");
      const escrow = await ethers.deployContract("JobEscrow", [await hostile.getAddress()]);
      const escrowAddress = await escrow.getAddress();

      await escrow.connect(admin).grantEmployer(employer.address);
      await hostile.mint(employer.address, WAGE * 10n);
      await hostile.connect(employer).approve(escrowAddress, ethers.MaxUint256);
      const { workStart, workEnd } = await schedule();

      await hostile.setFeeBps(100); // 1% burned on transfer
      const received = WAGE - WAGE / 100n;
      await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd))
        .to.be.revertedWithCustomError(escrow, "DepositMismatch")
        .withArgs(WAGE, received);
      expect(await escrow.nextJobId()).to.equal(1n);
      expect(await hostile.balanceOf(escrowAddress)).to.equal(0n);

      await hostile.setFeeBps(0); // same token without fee works
      await expect(escrow.connect(employer).createJob(WAGE, workStart, workEnd)).to.emit(escrow, "JobCreated");
    });
  });
});
