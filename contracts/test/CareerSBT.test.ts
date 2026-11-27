import { expect } from "chai";
import {
  CID,
  CID2,
  CONSENT_TYPES,
  deployCareerFixture,
  domainOf,
  ethers,
  HASH1,
  HASH2,
  HASH3,
  issueTo,
  latest,
  MONTHS,
  MONTHS2,
  networkHelpers,
  packMonths,
  POLICY_HASH,
  signConsent,
  Status,
} from "./helpers/career.js";

const load = () => networkHelpers.loadFixture(deployCareerFixture);
const SECP256K1_N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");

describe("CareerSBT: deployment and interfaces", function () {
  it("name, symbol, owner, policy hash and EIP-712 domain", async function () {
    const { sbt, admin } = await load();
    expect(await sbt.name()).to.equal("SlotIn CareerSBT");
    expect(await sbt.symbol()).to.equal("SLOTCAREER");
    expect(await sbt.owner()).to.equal(admin.address);
    expect(await sbt.CONSENT_POLICY_HASH()).to.equal(POLICY_HASH);
    const d = await domainOf(sbt);
    expect(d.name).to.equal("SlotIn CareerSBT");
    expect(d.version).to.equal("1");
    expect(d.chainId).to.equal((await ethers.provider.getNetwork()).chainId);
    expect(d.verifyingContract).to.equal(await sbt.getAddress());
  });

  it("supportsInterface: ERC-165, ERC-721, metadata, ERC-5192 and ERC-4906 only", async function () {
    const { sbt } = await load();
    for (const id of ["0x01ffc9a7", "0x80ac58cd", "0x5b5e139f", "0xb45a3c0e", "0x49064906"]) {
      expect(await sbt.supportsInterface(id), id).to.equal(true);
    }
    for (const id of ["0x780e9d63", "0xffffffff", "0x00000000"]) expect(await sbt.supportsInterface(id), id).to.equal(false);
  });

  it("rejects a zero owner, a zero policy hash or a zero forwarder; renounceOwnership is disabled", async function () {
    const { sbt, forwarder, admin, outsider } = await load();
    await expect(ethers.deployContract("CareerSBT", [admin.address, POLICY_HASH, ethers.ZeroAddress])).to.be.revertedWithCustomError(sbt, "ZeroAddress");
    expect(await sbt.isTrustedForwarder(await forwarder.getAddress())).to.equal(true);
    expect(await sbt.trustedForwarder()).to.equal(await forwarder.getAddress());
    await expect(ethers.deployContract("CareerSBT", [ethers.ZeroAddress, POLICY_HASH, await forwarder.getAddress()])).to.be.revertedWithCustomError(
      sbt,
      "OwnableInvalidOwner",
    );
    await expect(ethers.deployContract("CareerSBT", [admin.address, ethers.ZeroHash, await forwarder.getAddress()])).to.be.revertedWithCustomError(sbt, "ZeroPolicyHash");
    await expect(sbt.connect(admin).renounceOwnership()).to.be.revertedWithCustomError(sbt, "RenounceDisabled");
    await expect(sbt.connect(outsider).renounceOwnership()).to.be.revertedWithCustomError(sbt, "OwnableUnauthorizedAccount");
  });
});

describe("CareerSBT: issue with the worker's consent", function () {
  it("mints token 1 with the given content, version 1, ACTIVE, events and nonce increment", async function () {
    const { sbt, admin, worker, worker2 } = await load();
    const { signature, value } = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS });
    const tx = sbt.connect(admin).issue(worker.address, HASH1, CID, MONTHS, value.deadline, signature);
    await expect(tx).to.emit(sbt, "Transfer").withArgs(ethers.ZeroAddress, worker.address, 1n);
    await expect(tx).to.emit(sbt, "Locked").withArgs(1n);
    await expect(tx).to.emit(sbt, "CredentialIssued").withArgs(1n, worker.address, 1n, HASH1, CID, MONTHS);
    const ts = await latest();
    expect(await sbt.ownerOf(1n)).to.equal(worker.address);
    expect(await sbt.tokenOf(worker.address)).to.equal(1n);
    expect(await sbt.balanceOf(worker.address)).to.equal(1n);
    const c = await sbt.credentialOf(1n);
    expect([c.jsonHash, c.months, c.version, c.issuedAt, c.updatedAt, c.status, c.jsonCid]).to.deep.equal([HASH1, MONTHS, 1n, ts, ts, Status.ACTIVE, CID]);
    expect((await sbt.monthsOf(1n)).map(Number)).to.deep.equal([2, 0, 3, 0, 0]);
    expect(await sbt.consentNonce(worker.address)).to.equal(1n);
    expect(await sbt.locked(1n)).to.equal(true);
    // sequential ids
    expect(await issueTo(sbt, admin, worker2)).to.equal(2n);
  });

  it("consentDigest equals the EIP-712 digest ethers computes for the same typed data", async function () {
    const { sbt, worker } = await load();
    const { value } = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS });
    const expected = ethers.TypedDataEncoder.hash(await domainOf(sbt), CONSENT_TYPES, value);
    expect(await sbt.consentDigest(worker.address, 0n, 1n, HASH1, CID, MONTHS, value.nonce, value.deadline)).to.equal(expected);
  });

  it("only the owner may issue; zero address, zero hash, empty / too long CID and zero months are refused", async function () {
    const { sbt, admin, worker, outsider } = await load();
    const ok = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS });
    await expect(sbt.connect(outsider).issue(worker.address, HASH1, CID, MONTHS, ok.value.deadline, ok.signature)).to.be.revertedWithCustomError(
      sbt,
      "OwnableUnauthorizedAccount",
    );
    await expect(sbt.connect(admin).issue(ethers.ZeroAddress, HASH1, CID, MONTHS, ok.value.deadline, ok.signature)).to.be.revertedWithCustomError(sbt, "ZeroAddress");
    const bad: [string, string, bigint][] = [
      [ethers.ZeroHash, CID, MONTHS],
      [HASH1, "", MONTHS],
      [HASH1, "b".repeat(101), MONTHS],
      [HASH1, CID, 0n],
    ];
    for (const [hash, cid, months] of bad) {
      const s = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: hash, cid, months });
      await expect(sbt.connect(admin).issue(worker.address, hash, cid, months, s.value.deadline, s.signature)).to.be.revertedWithCustomError(sbt, "InvalidContent");
    }
    // a 100-byte CID is accepted
    const long = "b".repeat(100);
    const s = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: long, months: MONTHS });
    await sbt.connect(admin).issue(worker.address, HASH1, long, MONTHS, s.value.deadline, s.signature);
    expect((await sbt.credentialOf(1n)).jsonCid).to.equal(long);
  });

  it("one token per wallet", async function () {
    const { sbt, admin, worker } = await load();
    await issueTo(sbt, admin, worker);
    const s = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH2, cid: CID2, months: MONTHS });
    await expect(sbt.connect(admin).issue(worker.address, HASH2, CID2, MONTHS, s.value.deadline, s.signature))
      .to.be.revertedWithCustomError(sbt, "AlreadyIssued")
      .withArgs(worker.address, 1n);
  });

  it("deadline: accepted at the deadline second, refused one second after", async function () {
    const { sbt, admin, worker, worker2 } = await load();
    const deadline = (await latest()) + 100n;
    const a = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS }, { deadline });
    await networkHelpers.time.setNextBlockTimestamp(deadline);
    await sbt.connect(admin).issue(worker.address, HASH1, CID, MONTHS, deadline, a.signature);
    const d2 = (await latest()) + 100n;
    const b = await signConsent(sbt, worker2, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS }, { deadline: d2 });
    await networkHelpers.time.setNextBlockTimestamp(d2 + 1n);
    await expect(sbt.connect(admin).issue(worker2.address, HASH1, CID, MONTHS, d2, b.signature))
      .to.be.revertedWithCustomError(sbt, "ConsentExpired")
      .withArgs(d2);
  });

  it("refuses a consent signed by someone else, for other content, version, token, policy, chain, contract or nonce", async function () {
    const { sbt, forwarder, admin, worker, outsider } = await load();
    const f = { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS };
    const other = await ethers.deployContract("CareerSBT", [admin.address, POLICY_HASH, await forwarder.getAddress()]);
    const d = await domainOf(sbt);
    const variants = [
      await signConsent(sbt, outsider, { ...f, owner: worker.address }), // wrong signer
      await signConsent(sbt, worker, { ...f, jsonHash: HASH2 }),
      await signConsent(sbt, worker, { ...f, cid: CID2 }),
      await signConsent(sbt, worker, { ...f, months: MONTHS2 }),
      await signConsent(sbt, worker, { ...f, targetVersion: 2n }),
      await signConsent(sbt, worker, { ...f, tokenId: 1n }),
      await signConsent(sbt, worker, f, { policyHash: ethers.id("other policy") }),
      await signConsent(sbt, worker, f, { nonce: 1n }),
      await signConsent(sbt, worker, f, {}, { ...d, chainId: 1n }),
      await signConsent(sbt, worker, f, {}, await domainOf(other)),
      await signConsent(sbt, worker, f, {}, { ...d, name: "Other" }),
    ];
    for (const [i, v] of variants.entries()) {
      await expect(sbt.connect(admin).issue(worker.address, HASH1, CID, MONTHS, v.value.deadline, v.signature), `variant ${i}`).to.be.revertedWithCustomError(
        sbt,
        "InvalidConsentSignature",
      );
    }
    // garbage and wrong-length signatures
    const { value } = variants[1];
    for (const sig of ["0x", "0x1234", ethers.hexlify(ethers.randomBytes(65)), ethers.hexlify(ethers.randomBytes(64))]) {
      await expect(sbt.connect(admin).issue(worker.address, HASH1, CID, MONTHS, value.deadline, sig)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
    }
    expect(await sbt.tokenOf(worker.address)).to.equal(0n);
  });

  it("refuses the malleable (high-s) twin of a valid signature, and a used signature cannot be replayed", async function () {
    const { sbt, admin, worker } = await load();
    const tokenId = await issueTo(sbt, admin, worker);
    const f = { tokenId, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 };
    const { signature, value } = await signConsent(sbt, worker, f);
    const sig = ethers.Signature.from(signature);
    const twin = ethers.concat([sig.r, ethers.toBeHex(SECP256K1_N - BigInt(sig.s), 32), sig.v === 27 ? "0x1c" : "0x1b"]);
    await expect(sbt.connect(admin).update(tokenId, 1n, HASH2, CID2, MONTHS2, value.deadline, twin)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
    await sbt.connect(admin).update(tokenId, 1n, HASH2, CID2, MONTHS2, value.deadline, signature);
    // replay: the version moved on, and the nonce was consumed even for a matching version
    await expect(sbt.connect(admin).update(tokenId, 2n, HASH2, CID2, MONTHS2, value.deadline, signature)).to.be.revertedWithCustomError(sbt, "SameCredential");
    await expect(sbt.connect(admin).update(tokenId, 2n, HASH3, CID2, MONTHS2, value.deadline, signature)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
  });
});

describe("CareerSBT: soulbound", function () {
  it("transfers, safe transfers, approvals and operator approvals are blocked", async function () {
    const { sbt, admin, worker, outsider } = await load();
    const id = await issueTo(sbt, admin, worker);
    const w = sbt.connect(worker);
    await expect(w.transferFrom(worker.address, outsider.address, id)).to.be.revertedWithCustomError(sbt, "SoulboundTransferBlocked");
    await expect(w["safeTransferFrom(address,address,uint256)"](worker.address, outsider.address, id)).to.be.revertedWithCustomError(
      sbt,
      "SoulboundTransferBlocked",
    );
    await expect(w["safeTransferFrom(address,address,uint256,bytes)"](worker.address, outsider.address, id, "0x")).to.be.revertedWithCustomError(
      sbt,
      "SoulboundTransferBlocked",
    );
    await expect(w.approve(outsider.address, id)).to.be.revertedWithCustomError(sbt, "ApprovalDisabled");
    await expect(w.setApprovalForAll(outsider.address, true)).to.be.revertedWithCustomError(sbt, "ApprovalDisabled");
    // the admin cannot move it either
    await expect(sbt.connect(admin).transferFrom(worker.address, admin.address, id)).to.be.revertedWithCustomError(sbt, "SoulboundTransferBlocked");
    expect(await sbt.ownerOf(id)).to.equal(worker.address);
    expect(await sbt.getApproved(id)).to.equal(ethers.ZeroAddress);
    expect(await sbt.isApprovedForAll(worker.address, outsider.address)).to.equal(false);
    await expect(sbt.locked(99n)).to.be.revertedWithCustomError(sbt, "ERC721NonexistentToken");
    // no burn function in the ABI
    expect(sbt.interface.getFunction("burn" as never)).to.equal(null);
  });
});

describe("CareerSBT: update, revoke and re-activation", function () {
  it("update: new version and content, issuedAt kept, events, nonce consumed", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    const issuedAt = (await sbt.credentialOf(id)).issuedAt;
    const s = await signConsent(sbt, worker, { tokenId: id, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    const tx = sbt.connect(admin).update(id, 1n, HASH2, CID2, MONTHS2, s.value.deadline, s.signature);
    await expect(tx).to.emit(sbt, "CredentialUpdated").withArgs(id, 2n, HASH2, CID2, MONTHS2, false);
    await expect(tx).to.emit(sbt, "MetadataUpdate").withArgs(id);
    const c = await sbt.credentialOf(id);
    expect([c.jsonHash, c.jsonCid, c.months, c.version, c.status, c.issuedAt, c.updatedAt]).to.deep.equal([
      HASH2,
      CID2,
      MONTHS2,
      2n,
      Status.ACTIVE,
      issuedAt,
      await latest(),
    ]);
    expect(await sbt.consentNonce(worker.address)).to.equal(2n);
  });

  it("update refusals: stale version, same hash, unknown token, invalid content, non-owner caller, consent of another wallet", async function () {
    const { sbt, admin, worker, worker2, outsider } = await load();
    const id = await issueTo(sbt, admin, worker);
    await issueTo(sbt, admin, worker2);
    const s = await signConsent(sbt, worker, { tokenId: id, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    await expect(sbt.connect(admin).update(id, 2n, HASH2, CID2, MONTHS2, s.value.deadline, s.signature))
      .to.be.revertedWithCustomError(sbt, "StaleVersion")
      .withArgs(2n, 1n);
    await expect(sbt.connect(admin).update(id, 1n, HASH1, CID2, MONTHS2, s.value.deadline, s.signature)).to.be.revertedWithCustomError(sbt, "SameCredential");
    await expect(sbt.connect(admin).update(9n, 1n, HASH2, CID2, MONTHS2, s.value.deadline, s.signature))
      .to.be.revertedWithCustomError(sbt, "NonexistentCredential")
      .withArgs(9n);
    await expect(sbt.connect(admin).update(id, 1n, HASH2, CID2, 0n, s.value.deadline, s.signature)).to.be.revertedWithCustomError(sbt, "InvalidContent");
    await expect(sbt.connect(outsider).update(id, 1n, HASH2, CID2, MONTHS2, s.value.deadline, s.signature)).to.be.revertedWithCustomError(
      sbt,
      "OwnableUnauthorizedAccount",
    );
    // worker2 signs a consent for worker's token: the token owner must sign
    const w2 = await signConsent(sbt, worker2, { owner: worker2.address, tokenId: id, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    await expect(sbt.connect(admin).update(id, 1n, HASH2, CID2, MONTHS2, w2.value.deadline, w2.signature)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
  });

  it("revoke: REVOKED, version + 1, content kept, events; only ACTIVE and the current version", async function () {
    const { sbt, admin, worker, outsider } = await load();
    const id = await issueTo(sbt, admin, worker);
    await expect(sbt.connect(outsider).revoke(id, 1n)).to.be.revertedWithCustomError(sbt, "OwnableUnauthorizedAccount");
    await expect(sbt.connect(admin).revoke(id, 2n)).to.be.revertedWithCustomError(sbt, "StaleVersion");
    const tx = sbt.connect(admin).revoke(id, 1n);
    await expect(tx).to.emit(sbt, "CredentialRevoked").withArgs(id, 2n, admin.address);
    await expect(tx).to.emit(sbt, "MetadataUpdate").withArgs(id);
    const c = await sbt.credentialOf(id);
    expect([c.status, c.version, c.jsonHash, c.jsonCid, c.months]).to.deep.equal([Status.REVOKED, 2n, HASH1, CID, MONTHS]);
    await expect(sbt.connect(admin).revoke(id, 2n)).to.be.revertedWithCustomError(sbt, "NotActive").withArgs(id);
    await expect(sbt.connect(admin).revoke(7n, 1n)).to.be.revertedWithCustomError(sbt, "NonexistentCredential");
    // the token stays with the worker (no burn), still locked
    expect(await sbt.ownerOf(id)).to.equal(worker.address);
    expect(await sbt.locked(id)).to.equal(true);
    // no reason on-chain: revoke takes (tokenId, expectedVersion) and the event carries (tokenId, version, actor) only
    expect(sbt.interface.getFunction("revoke")!.inputs.map((i) => i.name)).to.deep.equal(["tokenId", "expectedVersion"]);
    expect(sbt.interface.getEvent("CredentialRevoked")!.inputs.map((i) => i.name)).to.deep.equal(["tokenId", "version", "actor"]);
    const receipt = await (await tx).wait();
    const log = receipt!.logs.find((l) => sbt.interface.parseLog(l)?.name === "CredentialRevoked")!;
    expect(log.data).to.equal(ethers.AbiCoder.defaultAbiCoder().encode(["uint32"], [2n]));
  });

  it("a consent signed before revocation can never be used afterwards; re-activation needs a new consent", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker); // nonce now 1
    // signed before the revocation: one for the then-next version, one already aimed at the version after revoke
    const before = await signConsent(sbt, worker, { tokenId: id, targetVersion: 2n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    const aimed = await signConsent(sbt, worker, { tokenId: id, targetVersion: 3n, jsonHash: HASH2, cid: CID2, months: MONTHS2 });
    await sbt.connect(admin).revoke(id, 1n); // version 2, nonce 2
    expect(await sbt.consentNonce(worker.address)).to.equal(2n);
    for (const s of [before, aimed]) {
      await expect(sbt.connect(admin).update(id, 2n, HASH2, CID2, MONTHS2, s.value.deadline, s.signature)).to.be.revertedWithCustomError(sbt, "InvalidConsentSignature");
    }
    expect((await sbt.credentialOf(id)).status).to.equal(Status.REVOKED);
    const fresh = await signConsent(sbt, worker, { tokenId: id, targetVersion: 3n, jsonHash: HASH3, cid: CID2, months: MONTHS2 });
    await expect(sbt.connect(admin).update(id, 2n, HASH3, CID2, MONTHS2, fresh.value.deadline, fresh.signature))
      .to.emit(sbt, "CredentialUpdated")
      .withArgs(id, 3n, HASH3, CID2, MONTHS2, true);
    const c = await sbt.credentialOf(id);
    expect([c.status, c.version, c.jsonHash]).to.deep.equal([Status.ACTIVE, 3n, HASH3]);
  });
});

describe("CareerSBT: ownership (two-step)", function () {
  it("transfer -> accept; the old owner loses every write right; only the pending owner can accept", async function () {
    const { sbt, admin, worker, outsider, newAdmin } = await load();
    await expect(sbt.connect(outsider).transferOwnership(outsider.address)).to.be.revertedWithCustomError(sbt, "OwnableUnauthorizedAccount");
    await sbt.connect(admin).transferOwnership(newAdmin.address);
    expect(await sbt.pendingOwner()).to.equal(newAdmin.address);
    expect(await sbt.owner()).to.equal(admin.address);
    await expect(sbt.connect(outsider).acceptOwnership()).to.be.revertedWithCustomError(sbt, "OwnableUnauthorizedAccount");
    await sbt.connect(newAdmin).acceptOwnership();
    expect(await sbt.owner()).to.equal(newAdmin.address);
    const s = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: MONTHS });
    await expect(sbt.connect(admin).issue(worker.address, HASH1, CID, MONTHS, s.value.deadline, s.signature)).to.be.revertedWithCustomError(
      sbt,
      "OwnableUnauthorizedAccount",
    );
    await sbt.connect(newAdmin).issue(worker.address, HASH1, CID, MONTHS, s.value.deadline, s.signature);
  });
});

describe("CareerSBT: metadata, storage layout and size", function () {
  it("tokenURI is base64 JSON with status, version and soulbound only (no hash, CID or months)", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    const decode = async () => {
      const uri = await sbt.tokenURI(id);
      expect(uri.startsWith("data:application/json;base64,")).to.equal(true);
      return Buffer.from(uri.slice(29), "base64").toString("utf8");
    };
    const text = await decode();
    const json = JSON.parse(text) as { name: string; attributes: { trait_type: string; value: unknown }[] };
    expect(json.name).to.equal("SlotIn CareerSBT #1");
    expect(json.attributes).to.deep.equal([
      { trait_type: "status", value: "ACTIVE" },
      { trait_type: "version", value: 1 },
      { trait_type: "soulbound", value: "true" },
    ]);
    for (const secret of [HASH1.slice(2), CID, "months"]) expect(text.includes(secret)).to.equal(false);
    await sbt.connect(admin).revoke(id, 1n);
    expect(JSON.parse(await decode()).attributes[0].value).to.equal("REVOKED");
    await expect(sbt.tokenURI(5n)).to.be.revertedWithCustomError(sbt, "NonexistentCredential");
  });

  it("storage layout read back from the chain: inherited slots, then _lastTokenId, _credentials, tokenOf, consentNonce; packed credential", async function () {
    const { sbt, admin, worker } = await load();
    const id = await issueTo(sbt, admin, worker);
    const addr = await sbt.getAddress();
    const at = (slot: bigint) => ethers.provider.getStorage(addr, slot);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const mapSlot = (key: string, keyType: string, slot: bigint) => BigInt(ethers.keccak256(coder.encode([keyType, "uint256"], [key, slot])));
    // ERC721: 0 _name, 1 _symbol, 2 _owners, 3 _balances, 4 _tokenApprovals, 5 _operatorApprovals;
    // EIP712: 6 _nameFallback, 7 _versionFallback; Ownable: 8 _owner; Ownable2Step: 9 _pendingOwner
    expect(BigInt(await at(mapSlot(ethers.toBeHex(id, 32), "uint256", 2n)))).to.equal(BigInt(worker.address));
    expect(BigInt(await at(8n))).to.equal(BigInt(admin.address));
    expect(BigInt(await at(10n))).to.equal(1n); // _lastTokenId
    expect(BigInt(await at(mapSlot(worker.address, "address", 12n)))).to.equal(id); // tokenOf
    expect(BigInt(await at(mapSlot(worker.address, "address", 13n)))).to.equal(1n); // consentNonce
    const base = mapSlot(ethers.toBeHex(id, 32), "uint256", 11n); // _credentials[id]
    expect(await at(base)).to.equal(HASH1);
    // slot +1: months (80 bits) | version (32) | issuedAt (40) | updatedAt (40) | status (8) = 200 bits
    const packed = BigInt(await at(base + 1n));
    const ts = (await sbt.credentialOf(id)).issuedAt;
    expect(packed & ((1n << 80n) - 1n)).to.equal(MONTHS);
    expect((packed >> 80n) & 0xffffffffn).to.equal(1n);
    expect((packed >> 112n) & ((1n << 40n) - 1n)).to.equal(ts);
    expect((packed >> 152n) & ((1n << 40n) - 1n)).to.equal(ts);
    expect((packed >> 192n) & 0xffn).to.equal(Status.ACTIVE);
    expect(packed >> 200n).to.equal(0n);
    // slot +2: jsonCid (long string: length * 2 + 1)
    expect(BigInt(await at(base + 2n))).to.equal(BigInt(CID.length * 2 + 1));
  });

  it("runtime bytecode is below the 24,576-byte limit", async function () {
    const { sbt } = await load();
    const code = await ethers.provider.getCode(await sbt.getAddress());
    const size = (code.length - 2) / 2;
    expect(size).to.be.below(24_576);
    console.log(`      CareerSBT runtime size: ${size} bytes`);
  });

  it("months packing helper matches the contract's decoding for every category", async function () {
    const { sbt, admin, worker } = await load();
    const m = packMonths([1, 2, 3, 4, 65535]);
    const s = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash: HASH1, cid: CID, months: m });
    await sbt.connect(admin).issue(worker.address, HASH1, CID, m, s.value.deadline, s.signature);
    expect((await sbt.monthsOf(1n)).map(Number)).to.deep.equal([1, 2, 3, 4, 65535]);
  });
});
