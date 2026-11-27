/**
 * Gas used by CareerSBT (DECISIONS.md §15.7), measured on the in-process Hardhat network (no node, no
 * deployment record): deployment, first issue, second issue (another worker), update, revoke and the
 * re-activating update, and the holder's own revocation (direct, and relayed through the trusted forwarder
 * from the same snapshot). Values are receipt gasUsed (21,000 base included).
 *
 * Usage: npm run gas:career
 */
import { readFileSync } from "node:fs";
import { network } from "hardhat";

const { ethers } = await network.create();
const [admin, worker, worker2, relayer] = await ethers.getSigners();
const policyHash = ethers.keccak256(readFileSync(new URL("../../shared/career/consent-policy-v1.txt", import.meta.url)));
// realistic sizes: CIDv1 base32 (59 chars), 32-byte hashes
const CID_A = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const CID_B = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
const months = (m: number[]) => m.reduce((acc, n, i) => acc | (BigInt(n) << BigInt(16 * i)), 0n);

const forwarder = await ethers.deployContract("ERC2771Forwarder", ["SlotInForwarder"]);
const factory = await ethers.getContractFactory("CareerSBT");
const sbt = await factory.deploy(admin.address, policyHash, await forwarder.getAddress());
const deployReceipt = await sbt.deploymentTransaction()!.wait();
const d = await sbt.eip712Domain();
const domain = { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: d.verifyingContract };
const TYPES = {
  Consent: [
    { name: "owner", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "targetVersion", type: "uint32" },
    { name: "jsonHash", type: "bytes32" },
    { name: "cidHash", type: "bytes32" },
    { name: "months", type: "uint80" },
    { name: "policyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

async function consent(signer: typeof worker, tokenId: bigint, targetVersion: bigint, jsonHash: string, cid: string, m: bigint) {
  const deadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 600n;
  const value = {
    owner: signer.address,
    tokenId,
    targetVersion,
    jsonHash,
    cidHash: ethers.keccak256(ethers.toUtf8Bytes(cid)),
    months: m,
    policyHash,
    nonce: await sbt.consentNonce(signer.address),
    deadline,
  };
  return { deadline, signature: await signer.signTypedData(domain, TYPES, value) };
}

const gas = async (p: Promise<{ wait(): Promise<{ gasUsed: bigint } | null> }>) => (await (await p).wait())!.gasUsed;
const h = (s: string) => ethers.id(s);

const m1 = months([2, 0, 3, 0, 0]);
let c = await consent(worker, 0n, 1n, h("v1"), CID_A, m1);
const issue1 = await gas(sbt.connect(admin).issue(worker.address, h("v1"), CID_A, m1, c.deadline, c.signature));
c = await consent(worker2, 0n, 1n, h("w2"), CID_A, m1);
const issue2 = await gas(sbt.connect(admin).issue(worker2.address, h("w2"), CID_A, m1, c.deadline, c.signature));
const m2 = months([2, 0, 7, 1, 0]);
c = await consent(worker, 1n, 2n, h("v2"), CID_B, m2);
const update = await gas(sbt.connect(admin).update(1n, 1n, h("v2"), CID_B, m2, c.deadline, c.signature));
const revoke = await gas(sbt.connect(admin).revoke(1n, 2n));
c = await consent(worker, 1n, 4n, h("v4"), CID_A, m1);
const reactivate = await gas(sbt.connect(admin).update(1n, 3n, h("v4"), CID_A, m1, c.deadline, c.signature));

// holder revocation of worker2's token (#2, v1): direct vs relayed, same snapshot
const snap = await ethers.provider.send("evm_snapshot", []);
const holderDirect = await gas(sbt.connect(worker2).revokeByHolder(2n, 1n));
await ethers.provider.send("evm_revert", [snap]);
const fd = await forwarder.eip712Domain();
const fwdDomain = { name: fd.name, version: fd.version, chainId: fd.chainId, verifyingContract: fd.verifyingContract };
const FWD_TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
};
async function relayed(nonceUsedBefore: boolean) {
  const s = await ethers.provider.send("evm_snapshot", []);
  if (nonceUsedBefore) {
    // consume worker2's first forwarder nonce with a harmless relayed call (tokenOf) so the measured request
    // does not include the first write of the nonce slot
    const data0 = sbt.interface.encodeFunctionData("tokenOf", [worker2.address]);
    const m0 = { from: worker2.address, to: await sbt.getAddress(), value: 0n, gas: 100_000n, nonce: await forwarder.nonces(worker2.address), deadline: BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 600n, data: data0 };
    await (await forwarder.connect(relayer).execute({ ...m0, signature: await worker2.signTypedData(fwdDomain, FWD_TYPES, m0) })).wait();
  }
  const data = sbt.interface.encodeFunctionData("revokeByHolder", [2n, 1n]);
  const m = { from: worker2.address, to: await sbt.getAddress(), value: 0n, gas: 100_000n, nonce: await forwarder.nonces(worker2.address), deadline: BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 600n, data };
  const g = await gas(forwarder.connect(relayer).execute({ ...m, signature: await worker2.signTypedData(fwdDomain, FWD_TYPES, m) }));
  await ethers.provider.send("evm_revert", [s]);
  return g;
}
const holderRelayedFirst = await relayed(false);
const holderRelayed = await relayed(true);

const rows: [string, bigint][] = [
  ["deploy", deployReceipt!.gasUsed],
  ["issue (first token)", issue1],
  ["issue (next token)", issue2],
  ["update", update],
  ["revoke", revoke],
  ["update (re-activation)", reactivate],
  ["revokeByHolder (direct)", holderDirect],
  ["revokeByHolder (relayed, nonce used)", holderRelayed],
  ["revokeByHolder (relayed, 1st request)", holderRelayedFirst],
];
console.log("CareerSBT gas (receipt gasUsed, in-process Hardhat network, solc 0.8.28, optimizer 200 runs)");
for (const [name, g] of rows) console.log(`  ${name.padEnd(38)} ${g.toLocaleString("en-US").padStart(10)}`);
const code = await ethers.provider.getCode(await sbt.getAddress());
console.log(`  runtime size                           ${((code.length - 2) / 2).toLocaleString("en-US").padStart(10)} bytes`);
