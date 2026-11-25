import { expect } from "chai";
import { deployEscrowFixture, ethers, networkHelpers } from "./helpers/jobEscrow.js";

describe("JobEscrow: admin and employer role", function () {
  describe("deployment", function () {
    it("sets the deployer as admin and fixes the token address", async function () {
      const { escrow, token, admin } = await networkHelpers.loadFixture(deployEscrowFixture);
      expect(await escrow.admin()).to.equal(admin.address);
      expect(await escrow.pendingAdmin()).to.equal(ethers.ZeroAddress);
      expect(await escrow.token()).to.equal(await token.getAddress());
      expect(await escrow.nextJobId()).to.equal(1n);
    });

    it("rejects a zero token address", async function () {
      const { escrow, forwarderAddress } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(
        ethers.deployContract("JobEscrow", [ethers.ZeroAddress, forwarderAddress]),
      ).to.be.revertedWithCustomError(escrow, "ZeroAddress");
    });

    it("rejects a zero forwarder address and fixes the trusted forwarder at deployment", async function () {
      const { escrow, token, forwarderAddress } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(
        ethers.deployContract("JobEscrow", [await token.getAddress(), ethers.ZeroAddress]),
      ).to.be.revertedWithCustomError(escrow, "ZeroAddress");

      expect(await escrow.trustedForwarder()).to.equal(forwarderAddress);
      expect(await escrow.isTrustedForwarder(forwarderAddress)).to.equal(true);
      // no setter: the only state-changing functions are the ones listed in the ABI test below
      const setters: string[] = [];
      escrow.interface.forEachFunction((f) => {
        if (!f.constant && /forwarder/i.test(f.name)) setters.push(f.name);
      });
      expect(setters).to.deep.equal([]);
    });
  });

  describe("grantEmployer / revokeEmployer", function () {
    it("lets the admin grant and revoke the employer role with events", async function () {
      const { escrow, admin, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);

      await expect(escrow.connect(admin).grantEmployer(outsider.address))
        .to.emit(escrow, "EmployerGranted")
        .withArgs(outsider.address);
      expect(await escrow.isEmployer(outsider.address)).to.equal(true);

      await expect(escrow.connect(admin).revokeEmployer(outsider.address))
        .to.emit(escrow, "EmployerRevoked")
        .withArgs(outsider.address);
      expect(await escrow.isEmployer(outsider.address)).to.equal(false);
    });

    it("rejects grant/revoke from non-admin accounts (including employers)", async function () {
      const { escrow, employer, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);

      await expect(escrow.connect(outsider).grantEmployer(outsider.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
      await expect(escrow.connect(employer).grantEmployer(outsider.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
      await expect(escrow.connect(employer).revokeEmployer(employer.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
    });

    it("rejects zero address and no-op role changes", async function () {
      const { escrow, admin, employer, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);

      await expect(escrow.connect(admin).grantEmployer(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        escrow,
        "ZeroAddress",
      );
      await expect(escrow.connect(admin).grantEmployer(employer.address))
        .to.be.revertedWithCustomError(escrow, "RoleUnchanged")
        .withArgs(employer.address);
      await expect(escrow.connect(admin).revokeEmployer(outsider.address))
        .to.be.revertedWithCustomError(escrow, "RoleUnchanged")
        .withArgs(outsider.address);
    });
  });

  describe("two-step admin transfer", function () {
    it("transfers admin only after the pending admin accepts", async function () {
      const { escrow, admin, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);

      await expect(escrow.connect(admin).transferAdmin(outsider.address))
        .to.emit(escrow, "AdminTransferStarted")
        .withArgs(admin.address, outsider.address);
      expect(await escrow.admin()).to.equal(admin.address); // not yet transferred
      expect(await escrow.pendingAdmin()).to.equal(outsider.address);

      await expect(escrow.connect(outsider).acceptAdmin())
        .to.emit(escrow, "AdminTransferred")
        .withArgs(admin.address, outsider.address);
      expect(await escrow.admin()).to.equal(outsider.address);
      expect(await escrow.pendingAdmin()).to.equal(ethers.ZeroAddress);
    });

    it("removes all admin rights from the previous admin after transfer", async function () {
      const { escrow, admin, outsider, worker } = await networkHelpers.loadFixture(deployEscrowFixture);
      await escrow.connect(admin).transferAdmin(outsider.address);
      await escrow.connect(outsider).acceptAdmin();

      await expect(escrow.connect(admin).grantEmployer(worker.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
      await expect(escrow.connect(admin).transferAdmin(admin.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
      await expect(escrow.connect(outsider).grantEmployer(worker.address)).to.emit(escrow, "EmployerGranted");
    });

    it("rejects acceptAdmin from anyone except the pending admin", async function () {
      const { escrow, admin, outsider, worker } = await networkHelpers.loadFixture(deployEscrowFixture);

      await expect(escrow.connect(outsider).acceptAdmin()).to.be.revertedWithCustomError(escrow, "NotPendingAdmin");

      await escrow.connect(admin).transferAdmin(outsider.address);
      await expect(escrow.connect(worker).acceptAdmin()).to.be.revertedWithCustomError(escrow, "NotPendingAdmin");
      await expect(escrow.connect(admin).acceptAdmin()).to.be.revertedWithCustomError(escrow, "NotPendingAdmin");
    });

    it("lets the admin cancel a pending transfer with address(0)", async function () {
      const { escrow, admin, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      await escrow.connect(admin).transferAdmin(outsider.address);
      await escrow.connect(admin).transferAdmin(ethers.ZeroAddress);

      await expect(escrow.connect(outsider).acceptAdmin()).to.be.revertedWithCustomError(escrow, "NotPendingAdmin");
      expect(await escrow.admin()).to.equal(admin.address);
    });

    it("rejects transferAdmin from non-admin accounts", async function () {
      const { escrow, outsider } = await networkHelpers.loadFixture(deployEscrowFixture);
      await expect(escrow.connect(outsider).transferAdmin(outsider.address)).to.be.revertedWithCustomError(
        escrow,
        "NotAdmin",
      );
    });
  });

  describe("no admin access to funds", function () {
    it("exposes only the expected state-changing functions (no withdraw / sweep / pause / upgrade)", async function () {
      const { escrow } = await networkHelpers.loadFixture(deployEscrowFixture);
      const writeFunctions: string[] = [];
      escrow.interface.forEachFunction((f) => {
        if (!f.constant) writeFunctions.push(f.format("sighash"));
      });

      // Full signatures, so a changed parameter list (e.g. the offer nonce) is caught too.
      expect(writeFunctions.sort()).to.deep.equal(
        [
          // stage 3 (offer responses carry the offer nonce; terms hash and work category added in 5-B)
          "acceptAdmin()",
          "acceptHire(uint256,uint32,bytes32)",
          "cancelJob(uint256)",
          "createJob(uint256,uint64,uint64,uint16,bytes32)",
          "expireJob(uint256)",
          "grantEmployer(address)",
          "hireWorker(uint256,address)",
          "rejectOffer(uint256,uint32)",
          "revokeEmployer(address)",
          "transferAdmin(address)",
          "withdrawOffer(uint256,uint32)",
          // stage 4
          "agreeCancellation(uint256,uint64)",
          "approveCompletion(uint256)",
          "claimPayment(uint256)",
          "rejectCancellation(uint256,uint64)",
          "requestCancellation(uint256)",
          // stage 5
          "agreeSettlement(uint256,uint64,uint8)",
          "proposeSettlement(uint256,uint8)",
          "raiseDispute(uint256)",
          "rejectSettlement(uint256,uint64)",
          "withdrawSettlement(uint256,uint64)",
        ].sort(),
      );
    });
  });
});
