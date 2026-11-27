import { expect } from "chai";
import {
  CID,
  CID2,
  deployCareerFixture,
  ethers,
  HASH1,
  HASH2,
  issueTo,
  MONTHS,
  MONTHS2,
  networkHelpers,
  signConsent,
  signForward,
  Status,
} from "./helpers/career.js";

const load = () => networkHelpers.loadFixture(deployCareerFixture);

/** Forwarder's ExecutedForwardRequest of a receipt. */
function executed(f: Awaited<ReturnType<typeof deployCareerFixture>>, receipt: { logs: readonly { topics: readonly string[]; data: string }[] }) {
  for (const l of receipt.logs) {
    try {
      const p = f.forwarder.interface.parseLog({ topics: [...l.topics], data: l.data });
      if (p?.name === "ExecutedForwardRequest") return p;
    } catch {
      /* other contract */
    }
  }
  return null;
}

describe("CareerSBT: revocation by the holder (E1, direct)", function () {
  it("the holder revokes their own ACTIVE credential: REVOKED, version + 1, consent nonce + 1, actor = holder", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    const nonce = await sbt.consentNonce(worker.address);
    const tx = sbt.connect(worker).revokeByHolder(id, 1n);
    await expect(tx).to.emit(sbt, "CredentialRevoked").withArgs(id, 2n, worker.address);
    await expect(tx).to.emit(sbt, "MetadataUpdate").withArgs(id);
    const c = await sbt.credentialOf(id);
    expect([c.status, c.version, c.jsonHash, c.jsonCid, c.months]).to.deep.equal([Status.REVOKED, 2n, HASH1, CID, MONTHS]);
    expect(await sbt.consentNonce(worker.address)).to.equal(nonce + 1n);
    expect(await sbt.ownerOf(id)).to.equal(worker.address); // no burn
    expect(await sbt.locked(id)).to.equal(true);
  });

  it("refusals: another worker, the admin, an outsider, an unknown token, a REVOKED credential, a stale version", async function () {
    const { sbt, admin, worker, worker2, outsider } = await load();
    const id = await issueTo(sbt, admin, worker);
    const id2 = await issueTo(sbt, admin, worker2);
    for (const who of [worker2, admin, outsider]) {
      await expect(sbt.connect(who).revokeByHolder(id, 1n)).to.be.revertedWithCustomError(sbt, "NotCredentialHolder").withArgs(id, who.address);
    }
    await expect(sbt.connect(worker).revokeByHolder(id2, 1n)).to.be.revertedWithCustomError(sbt, "NotCredentialHolder").withArgs(id2, worker.address);
    await expect(sbt.connect(worker).revokeByHolder(9n, 1n)).to.be.revertedWithCustomError(sbt, "NonexistentCredential").withArgs(9n);
    await expect(sbt.connect(worker).revokeByHolder(id, 2n)).to.be.revertedWithCustomError(sbt, "StaleVersion").withArgs(2n, 1n);
    await sbt.connect(worker).revokeByHolder(id, 1n);
    await expect(sbt.connect(worker).revokeByHolder(id, 2n)).to.be.revertedWithCustomError(sbt, "NotActive").withArgs(id);
    // the admin cannot revoke it again either; the other worker's credential is untouched
    await expect(sbt.connect(admin).revoke(id, 2n)).to.be.revertedWithCustomError(sbt, "NotActive");
    expect((await sbt.credentialOf(id2)).status).to.equal(Status.ACTIVE);
  });

  it("a consent signed before the holder's revocation is void; re-activation needs the admin's review and a new consent", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    const before = await signConsent(sbt, worker, { tokenId: id, targetVersion: 3n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    await sbt.connect(worker).revokeByHolder(id, 1n);
    await expect(sbt.connect(admin).update(id, 2n, HASH2, CID2, MONTHS2, before.value.deadline, before.signature)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
    // the holder cannot re-activate on their own (update is an owner function)
    const fresh = await signConsent(sbt, worker, { tokenId: id, targetVersion: 3n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    await expect(sbt.connect(worker).update(id, 2n, HASH2, CID2, MONTHS2, fresh.value.deadline, fresh.signature)).to.be.revertedWithCustomError(sbt, "OwnableUnauthorizedAccount");
    await expect(sbt.connect(admin).update(id, 2n, HASH2, CID2, MONTHS2, fresh.value.deadline, fresh.signature)).to.emit(sbt, "CredentialUpdated").withArgs(id, 3n, HASH2, CID2, MONTHS2, true);
    expect((await sbt.credentialOf(id)).status).to.equal(Status.ACTIVE);
  });

  it("the admin's revoke still works and records the admin as actor; the two paths share the version CAS", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    await expect(sbt.connect(admin).revoke(id, 1n)).to.emit(sbt, "CredentialRevoked").withArgs(id, 2n, admin.address);
    await expect(sbt.connect(worker).revokeByHolder(id, 1n)).to.be.revertedWithCustomError(sbt, "NotActive");
  });
});

describe("CareerSBT: gas-sponsored holder revocation through the trusted forwarder", function () {
  it("a zero-ETH holder signs; the relayer pays; actor = the signer, not the relayer or the forwarder", async function () {
    const f = await load();
    const { sbt, forwarder, admin, relayer } = f;
    const holder = ethers.Wallet.createRandom().connect(ethers.provider);
    const id = await issueTo(sbt, admin, holder);
    expect(await ethers.provider.getBalance(holder.address)).to.equal(0n);
    const req = await signForward(f, holder, await sbt.getAddress(), sbt.interface.encodeFunctionData("revokeByHolder", [id, 1n]));
    const before = await ethers.provider.getBalance(relayer.address);
    const receipt = (await (await forwarder.connect(relayer).execute(req)).wait())!;
    const ev = executed(f, receipt)!;
    expect([ev.args.signer, ev.args.success]).to.deep.equal([holder.address, true]);
    const log = receipt.logs.map((l) => { try { return sbt.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "CredentialRevoked")!;
    expect([log.args.tokenId, log.args.version, log.args.actor]).to.deep.equal([id, 2n, holder.address]);
    expect((await sbt.credentialOf(id)).status).to.equal(Status.REVOKED);
    expect(await ethers.provider.getBalance(holder.address)).to.equal(0n);
    expect(before - (await ethers.provider.getBalance(relayer.address))).to.equal(receipt.gasUsed * receipt.gasPrice);
  });

  it("refused through the forwarder: someone else's token, a replayed request, an expired request, a forged from", async function () {
    const f = await load();
    const { sbt, forwarder, admin, worker, worker2, relayer } = f;
    const id = await issueTo(sbt, admin, worker);
    await issueTo(sbt, admin, worker2);
    const addr = await sbt.getAddress();
    const data = sbt.interface.encodeFunctionData("revokeByHolder", [id, 1n]);
    // worker2 signs a revocation of worker's token: the inner call fails (execute reverts, nothing changes)
    const foreign = await signForward(f, worker2, addr, data);
    await expect(forwarder.connect(relayer).execute(foreign)).to.be.revertedWithCustomError(forwarder, "FailedCall");
    // a request whose signed `from` is worker but signed by worker2 is not valid
    const forged = await signForward(f, worker2, addr, data, { from: worker.address });
    expect(await forwarder.verify(forged)).to.equal(false);
    await expect(forwarder.connect(relayer).execute(forged)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderInvalidSigner");
    // expired
    const old = await signForward(f, worker, addr, data, { deadline: BigInt(await networkHelpers.time.latest()) - 1n });
    await expect(forwarder.connect(relayer).execute(old)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderExpiredRequest");
    // valid once, then the same request is refused (nonce used)
    const ok = await signForward(f, worker, addr, data);
    await forwarder.connect(relayer).execute(ok);
    expect(await forwarder.verify(ok)).to.equal(false);
    await expect(forwarder.connect(relayer).execute(ok)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderInvalidSigner");
    expect((await sbt.credentialOf(id)).status).to.equal(Status.REVOKED);
  });

  it("owner functions are direct-only: a request signed by the admin and relayed is refused (revoke, update, transferOwnership, renounceOwnership, acceptOwnership)", async function () {
    const f = await load();
    const { sbt, forwarder, admin, worker, newAdmin, relayer } = f;
    const id = await issueTo(sbt, admin, worker);
    const addr = await sbt.getAddress();
    const inner = async (data: string, from: string) => {
      try {
        await ethers.provider.call({ to: addr, from: await forwarder.getAddress(), data: ethers.concat([data, from]) });
        return "ok";
      } catch (e) {
        return sbt.interface.parseError((e as { data: string }).data)?.name;
      }
    };
    const c = await signConsent(sbt, worker, { tokenId: id, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    const calls = [
      sbt.interface.encodeFunctionData("revoke", [id, 1n]),
      sbt.interface.encodeFunctionData("update", [id, 1n, HASH2, CID2, MONTHS2, c.value.deadline, c.signature]),
      sbt.interface.encodeFunctionData("transferOwnership", [newAdmin.address]),
      sbt.interface.encodeFunctionData("renounceOwnership"),
    ];
    for (const data of calls) {
      expect(await inner(data, admin.address)).to.equal("ForwardedCallNotAllowed");
      const req = await signForward(f, admin, addr, data);
      await expect(forwarder.connect(relayer).execute(req)).to.be.revertedWithCustomError(forwarder, "FailedCall");
    }
    // acceptOwnership by the pending owner: direct only
    await sbt.connect(admin).transferOwnership(newAdmin.address);
    expect(await inner(sbt.interface.encodeFunctionData("acceptOwnership"), newAdmin.address)).to.equal("ForwardedCallNotAllowed");
    await sbt.connect(newAdmin).acceptOwnership();
    expect(await sbt.owner()).to.equal(newAdmin.address);
    expect((await sbt.credentialOf(id)).status).to.equal(Status.ACTIVE);
  });

  it("an untrusted caller cannot spoof the holder by appending an address to the calldata", async function () {
    const { sbt, admin, worker, outsider } = await load();
    const id = await issueTo(sbt, admin, worker);
    const data = ethers.concat([sbt.interface.encodeFunctionData("revokeByHolder", [id, 1n]), worker.address]);
    await expect(outsider.sendTransaction({ to: await sbt.getAddress(), data })).to.be.revertedWithCustomError(sbt, "NotCredentialHolder");
    expect((await sbt.credentialOf(id)).status).to.equal(Status.ACTIVE);
  });
});
