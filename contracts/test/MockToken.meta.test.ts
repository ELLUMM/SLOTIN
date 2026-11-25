import { expect } from "chai";
import { signCall, zeroEthWallet } from "./helpers/forwarder.js";
import { deployEscrowFixture, ethers, networkHelpers } from "./helpers/jobEscrow.js";

const FAUCET_AMOUNT = ethers.parseUnits("1000", 18);

/** MockToken through the ERC-2771 forwarder: every action is attributed to the signer, never the relayer. */
describe("MockToken: relayed calls (ERC-2771)", function () {
  async function fixture() {
    const f = await deployEscrowFixture();
    return { ...f, alice: zeroEthWallet(), bob: zeroEthWallet() };
  }

  it("trusts exactly the forwarder fixed at deployment and rejects a zero forwarder", async function () {
    const { token, forwarderAddress, relayer } = await networkHelpers.loadFixture(fixture);
    expect(await token.trustedForwarder()).to.equal(forwarderAddress);
    expect(await token.isTrustedForwarder(forwarderAddress)).to.equal(true);
    expect(await token.isTrustedForwarder(relayer.address)).to.equal(false);
    await expect(ethers.deployContract("MockToken", [ethers.ZeroAddress])).to.be.revertedWithCustomError(
      token,
      "ZeroAddress",
    );
  });

  it("faucet mints to the signer; the zero-ETH signer pays nothing and the relayer gets no tokens", async function () {
    const { token, forwarder, forwarderAddress, relayer, alice } = await networkHelpers.loadFixture(fixture);
    expect(await ethers.provider.getBalance(alice.address)).to.equal(0n);
    const relayerEth = await ethers.provider.getBalance(relayer.address);

    const request = await signCall(alice, forwarder, token, "faucet", []);
    const tx = await forwarder.connect(relayer).execute(request);
    const receipt = (await tx.wait())!;

    await expect(tx).to.emit(token, "Transfer").withArgs(ethers.ZeroAddress, alice.address, FAUCET_AMOUNT);
    await expect(tx).to.emit(forwarder, "ExecutedForwardRequest").withArgs(alice.address, 0n, true);
    expect(await token.balanceOf(alice.address)).to.equal(FAUCET_AMOUNT);
    expect(await token.balanceOf(relayer.address)).to.equal(0n);
    expect(await token.balanceOf(forwarderAddress)).to.equal(0n);
    expect(await ethers.provider.getBalance(alice.address)).to.equal(0n);
    expect(relayerEth - (await ethers.provider.getBalance(relayer.address))).to.equal(receipt.gasUsed * receipt.gasPrice);
  });

  it("approve / approve(0) set the allowance of the signer as owner", async function () {
    const { token, forwarder, escrowAddress, relayer, alice } = await networkHelpers.loadFixture(fixture);
    const amount = ethers.parseUnits("100", 18);

    await forwarder.connect(relayer).execute(await signCall(alice, forwarder, token, "approve", [escrowAddress, amount]));
    expect(await token.allowance(alice.address, escrowAddress)).to.equal(amount);
    expect(await token.allowance(relayer.address, escrowAddress)).to.equal(0n);

    await forwarder.connect(relayer).execute(await signCall(alice, forwarder, token, "approve", [escrowAddress, 0n]));
    expect(await token.allowance(alice.address, escrowAddress)).to.equal(0n);
  });

  it("transfer moves the signer's tokens and transferFrom spends the signer's allowance as spender", async function () {
    const { token, forwarder, relayer, alice, bob } = await networkHelpers.loadFixture(fixture);
    await forwarder.connect(relayer).execute(await signCall(alice, forwarder, token, "faucet", []));
    const ten = ethers.parseUnits("10", 18);

    await forwarder.connect(relayer).execute(await signCall(alice, forwarder, token, "transfer", [bob.address, ten]));
    expect(await token.balanceOf(bob.address)).to.equal(ten);

    // alice lets bob spend 5; bob (zero ETH) pulls 5 from alice to himself through the relayer
    const five = ethers.parseUnits("5", 18);
    await forwarder.connect(relayer).execute(await signCall(alice, forwarder, token, "approve", [bob.address, five]));
    await forwarder
      .connect(relayer)
      .execute(await signCall(bob, forwarder, token, "transferFrom", [alice.address, bob.address, five]));
    expect(await token.balanceOf(bob.address)).to.equal(ten + five);
    expect(await token.allowance(alice.address, bob.address)).to.equal(0n);
    expect(await token.balanceOf(alice.address)).to.equal(FAUCET_AMOUNT - ten - five);
  });

  it("ignores a forged sender suffix from an untrusted caller (it acts for itself)", async function () {
    const { token, escrowAddress, outsider, alice } = await networkHelpers.loadFixture(fixture);
    // outsider appends alice's address to the calldata, imitating the forwarder's suffix
    const faucetForged = ethers.concat([token.interface.encodeFunctionData("faucet"), alice.address]);
    await outsider.sendTransaction({ to: await token.getAddress(), data: faucetForged });
    expect(await token.balanceOf(outsider.address)).to.equal(FAUCET_AMOUNT);
    expect(await token.balanceOf(alice.address)).to.equal(0n);

    const approveForged = ethers.concat([
      token.interface.encodeFunctionData("approve", [escrowAddress, 1n]),
      alice.address,
    ]);
    await outsider.sendTransaction({ to: await token.getAddress(), data: approveForged });
    expect(await token.allowance(outsider.address, escrowAddress)).to.equal(1n);
    expect(await token.allowance(alice.address, escrowAddress)).to.equal(0n);
  });
});
