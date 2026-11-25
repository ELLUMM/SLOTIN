import { expect } from "chai";
import { network } from "hardhat";

const { ethers, networkHelpers } = await network.create();

const FAUCET_AMOUNT = ethers.parseUnits("1000", 18);

describe("MockToken", function () {
  async function deployFixture() {
    const [deployer, alice, bob] = await ethers.getSigners();
    const forwarder = await ethers.deployContract("ERC2771Forwarder", ["SlotInForwarder"]);
    const token = await ethers.deployContract("MockToken", [await forwarder.getAddress()]);
    return { token, deployer, alice, bob };
  }

  describe("metadata", function () {
    it("has the configured name, symbol and decimals", async function () {
      const { token } = await networkHelpers.loadFixture(deployFixture);
      expect(await token.name()).to.equal("SlotIn Test Token");
      expect(await token.symbol()).to.equal("SLOT");
      expect(await token.decimals()).to.equal(18n);
    });

    it("starts with zero supply (no pre-mint to the deployer)", async function () {
      const { token, deployer } = await networkHelpers.loadFixture(deployFixture);
      expect(await token.totalSupply()).to.equal(0n);
      expect(await token.balanceOf(deployer.address)).to.equal(0n);
    });

    it("exposes FAUCET_AMOUNT as 1,000 SLOT", async function () {
      const { token } = await networkHelpers.loadFixture(deployFixture);
      expect(await token.FAUCET_AMOUNT()).to.equal(FAUCET_AMOUNT);
    });
  });

  describe("faucet", function () {
    it("mints exactly 1,000 SLOT to the caller and emits Transfer from zero address", async function () {
      const { token, alice } = await networkHelpers.loadFixture(deployFixture);

      await expect(token.connect(alice).faucet())
        .to.emit(token, "Transfer")
        .withArgs(ethers.ZeroAddress, alice.address, FAUCET_AMOUNT);

      expect(await token.balanceOf(alice.address)).to.equal(FAUCET_AMOUNT);
      expect(await token.totalSupply()).to.equal(FAUCET_AMOUNT);
    });

    it("pays only the caller and does not change other balances", async function () {
      const { token, deployer, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await token.connect(alice).faucet();

      expect(await token.balanceOf(bob.address)).to.equal(0n);
      expect(await token.balanceOf(deployer.address)).to.equal(0n);
    });

    it("has no cooldown or call limit (repeated calls accumulate)", async function () {
      const { token, alice } = await networkHelpers.loadFixture(deployFixture);

      for (let i = 0; i < 3; i++) {
        await token.connect(alice).faucet();
      }

      expect(await token.balanceOf(alice.address)).to.equal(FAUCET_AMOUNT * 3n);
      expect(await token.totalSupply()).to.equal(FAUCET_AMOUNT * 3n);
    });

    it("lets multiple users mint independently", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await token.connect(alice).faucet();
      await token.connect(bob).faucet();

      expect(await token.balanceOf(alice.address)).to.equal(FAUCET_AMOUNT);
      expect(await token.balanceOf(bob.address)).to.equal(FAUCET_AMOUNT);
      expect(await token.totalSupply()).to.equal(FAUCET_AMOUNT * 2n);
    });

    it("takes no arguments, so recipient and amount cannot be chosen", async function () {
      const { token } = await networkHelpers.loadFixture(deployFixture);
      const faucetFragment = token.interface.getFunction("faucet");
      expect(faucetFragment).to.not.equal(null);
      expect(faucetFragment!.inputs.length).to.equal(0);
    });

    it("rejects calls that pass extra recipient/amount data (no hidden overload)", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      const tokenAddress = await token.getAddress();

      // Calldata for a hypothetical faucet(address,uint256): selector does not exist on the contract.
      const fakeIface = new ethers.Interface(["function faucet(address to, uint256 amount)"]);
      const data = fakeIface.encodeFunctionData("faucet", [bob.address, 10n ** 30n]);

      await expect(alice.sendTransaction({ to: tokenAddress, data })).to.be.revert(ethers);
      expect(await token.balanceOf(bob.address)).to.equal(0n);
      expect(await token.totalSupply()).to.equal(0n);
    });
  });

  describe("issuance paths", function () {
    it("has no mint function other than faucet (no owner/admin mint)", async function () {
      const { token } = await networkHelpers.loadFixture(deployFixture);
      const names: string[] = [];
      token.interface.forEachFunction((f) => names.push(f.name));

      expect(names).to.include("faucet");
      expect(names.filter((n) => /mint|owner/i.test(n))).to.deep.equal([]);
    });
  });

  describe("standard ERC-20 behaviour (used by JobEscrow)", function () {
    it("supports transfer", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await token.connect(alice).faucet();
      const amount = ethers.parseUnits("100", 18);

      await expect(token.connect(alice).transfer(bob.address, amount)).to.changeTokenBalances(
        ethers,
        token,
        [alice, bob],
        [-amount, amount],
      );
    });

    it("supports approve + transferFrom and consumes the allowance", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await token.connect(alice).faucet();
      const amount = ethers.parseUnits("250", 18);

      await token.connect(alice).approve(bob.address, amount);
      expect(await token.allowance(alice.address, bob.address)).to.equal(amount);

      await expect(token.connect(bob).transferFrom(alice.address, bob.address, amount)).to.changeTokenBalances(
        ethers,
        token,
        [alice, bob],
        [-amount, amount],
      );
      expect(await token.allowance(alice.address, bob.address)).to.equal(0n);
    });

    it("reverts transferFrom without enough allowance", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await token.connect(alice).faucet();

      await expect(token.connect(bob).transferFrom(alice.address, bob.address, 1n)).to.be.revertedWithCustomError(
        token,
        "ERC20InsufficientAllowance",
      );
    });

    it("reverts transfer above balance", async function () {
      const { token, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await expect(token.connect(alice).transfer(bob.address, 1n)).to.be.revertedWithCustomError(
        token,
        "ERC20InsufficientBalance",
      );
    });
  });
});
