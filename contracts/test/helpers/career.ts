import { readFileSync } from "node:fs";
import type { Signer, TypedDataDomain } from "ethers";
import { network } from "hardhat";

// One shared in-process network for the CareerSBT test files; loadFixture snapshots it per test.
export const { ethers, networkHelpers } = await network.create();

export const Status = { NONE: 0n, ACTIVE: 1n, REVOKED: 2n } as const;

/** keccak256 of the consent policy text (the exact file bytes), as the deploy script computes it. */
export const POLICY_HASH = ethers.keccak256(readFileSync(new URL("../../../shared/career/consent-policy-v1.txt", import.meta.url)));

export const CONSENT_TYPES = {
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

export const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
export const CID2 = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
export const HASH1 = ethers.id("credential json v1");
export const HASH2 = ethers.id("credential json v2");
export const HASH3 = ethers.id("credential json v3");
/** categories 1..5 -> uint80, 16 bits each */
export const packMonths = (m: number[]) => m.reduce((acc, n, i) => acc | (BigInt(n) << BigInt(16 * i)), 0n);
export const MONTHS = packMonths([2, 0, 3, 0, 0]);
export const MONTHS2 = packMonths([2, 0, 7, 1, 0]);

export async function deployCareerFixture() {
  const [admin, worker, worker2, outsider, newAdmin, relayer] = await ethers.getSigners();
  // the same unmodified OpenZeppelin forwarder JobEscrow and MockToken trust (gas sponsoring, §9-9)
  const forwarder = await ethers.deployContract("ERC2771Forwarder", ["SlotInForwarder"]);
  const sbt = await ethers.deployContract("CareerSBT", [admin.address, POLICY_HASH, await forwarder.getAddress()]);
  return { sbt, forwarder, admin, worker, worker2, outsider, newAdmin, relayer };
}

export const FORWARD_REQUEST_TYPES = {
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

type Fixture = Awaited<ReturnType<typeof deployCareerFixture>>;

/** Signs `data` for `to` as a forward request of the career fixture's forwarder (10-minute deadline). */
export async function signForward(
  f: Pick<Fixture, "forwarder">,
  signer: Signer,
  to: string,
  data: string,
  over: { from?: string; deadline?: bigint; nonce?: bigint } = {},
) {
  const from = over.from ?? (await signer.getAddress());
  const d = await f.forwarder.eip712Domain();
  const domain = { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: d.verifyingContract };
  const message = {
    from,
    to,
    value: 0n,
    gas: 200_000n,
    nonce: over.nonce ?? (await f.forwarder.nonces(from)),
    deadline: over.deadline ?? BigInt(await networkHelpers.time.latest()) + 600n,
    data,
  };
  const signature = await signer.signTypedData(domain, FORWARD_REQUEST_TYPES, message);
  return { from, to, value: 0n, gas: message.gas, deadline: message.deadline, data, signature };
}

type Sbt = Awaited<ReturnType<typeof deployCareerFixture>>["sbt"];

export async function domainOf(sbt: Sbt): Promise<TypedDataDomain> {
  const d = await sbt.eip712Domain();
  return { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: d.verifyingContract };
}

export interface ConsentValue {
  owner: string;
  tokenId: bigint;
  targetVersion: bigint;
  jsonHash: string;
  cidHash: string;
  months: bigint;
  policyHash: string;
  nonce: bigint;
  deadline: bigint;
}

export async function latest() {
  return BigInt(await networkHelpers.time.latest());
}

/**
 * The worker's consent signature. Defaults: current nonce, deadline now + 10 minutes, the deployed policy
 * hash; `over` replaces any field (and `domain` the EIP-712 domain) to build invalid signatures.
 */
export async function signConsent(
  sbt: Sbt,
  signer: Signer,
  fields: { owner?: string; tokenId: bigint; targetVersion: bigint; jsonHash: string; cid: string; months: bigint },
  over: Partial<ConsentValue> = {},
  domain?: TypedDataDomain,
) {
  const owner = fields.owner ?? (await signer.getAddress());
  const value: ConsentValue = {
    owner,
    tokenId: fields.tokenId,
    targetVersion: fields.targetVersion,
    jsonHash: fields.jsonHash,
    cidHash: ethers.keccak256(ethers.toUtf8Bytes(fields.cid)),
    months: fields.months,
    policyHash: POLICY_HASH,
    nonce: await sbt.consentNonce(owner),
    deadline: (await latest()) + 600n,
    ...over,
  };
  const signature = await signer.signTypedData(domain ?? (await domainOf(sbt)), CONSENT_TYPES, value);
  return { signature, value };
}

/** Issues to `worker` with a valid consent; returns the token id. */
export async function issueTo(sbt: Sbt, admin: Signer, worker: Signer, jsonHash = HASH1, cid = CID, months = MONTHS) {
  const { signature, value } = await signConsent(sbt, worker, { tokenId: 0n, targetVersion: 1n, jsonHash, cid, months });
  await (await sbt.connect(admin).issue(value.owner, jsonHash, cid, months, value.deadline, signature)).wait();
  return sbt.tokenOf(value.owner);
}
