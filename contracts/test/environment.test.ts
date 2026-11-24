import { expect } from "chai";
import { network } from "hardhat";

// Environment sanity check: local chain and block-time manipulation (needed for 72h tests).
describe("Development environment", function () {
  it("connects to the local Hardhat Network", async function () {
    const { ethers } = await network.create();
    const { chainId } = await ethers.provider.getNetwork();
    expect(chainId).to.equal(31337n);

    const signers = await ethers.getSigners();
    expect(signers.length).to.be.greaterThanOrEqual(4); // admin, employer, worker, third party
  });

  it("can advance block time by 72 hours", async function () {
    const { networkHelpers } = await network.create();
    const before = await networkHelpers.time.latest();
    const seventyTwoHours = 72 * 60 * 60;

    await networkHelpers.time.increase(seventyTwoHours);

    expect(await networkHelpers.time.latest()).to.be.greaterThanOrEqual(before + seventyTwoHours);
  });
});
