/**
 * Contract side of the M1 browser check: takes the Consent signed in MetaMask on /dev/crypto-check (JSON file
 * in CONSENT_JSON), deploys CareerSBT on a fresh in-process network (account #0, so the address is the
 * page's default 0x5FbDB2...0aa3, chainId 31337), and checks that the contract computes the same digest and
 * accepts the signature in issue(). Nothing is deployed to the development chain.
 *
 * Usage: CONSENT_JSON=/path/consent.json npx hardhat run scripts/career-consent-check.ts
 */
import { readFileSync } from "node:fs";
import { network } from "hardhat";

const file = process.env.CONSENT_JSON;
if (!file) throw new Error("set CONSENT_JSON to the JSON printed by the browser page");
const input = JSON.parse(readFileSync(file, "utf8")) as {
  domain: { verifyingContract: string; chainId: string };
  value: Record<string, string>;
  cid: string;
  signature: string;
  digest: string;
};
const { ethers } = await network.create();
const [admin] = await ethers.getSigners();
const policyHash = ethers.keccak256(readFileSync(new URL("../../shared/career/consent-policy-v1.txt", import.meta.url)));
if (policyHash !== input.value.policyHash) throw new Error(`policy hash differs: page ${input.value.policyHash}, file ${policyHash}`);
// first deployment of the in-process network (nonce 0) so the address matches the page; the forwarder only
// has to be a non-zero address that is not the admin (owner functions refuse calls from it)
const sbt = await ethers.deployContract("CareerSBT", [admin.address, policyHash, "0x000000000000000000000000000000000000dEaD"]);
const address = await sbt.getAddress();
const v = input.value;
const results: [string, boolean][] = [
  [`deployed at the page's verifyingContract (${address})`, address.toLowerCase() === input.domain.verifyingContract.toLowerCase()],
];
const digest = await sbt.consentDigest(v.owner, v.tokenId, v.targetVersion, v.jsonHash, input.cid, v.months, v.nonce, v.deadline);
results.push([`contract consentDigest = page digest (${digest})`, digest === input.digest]);
let accepted = false;
try {
  await (await sbt.issue(v.owner, v.jsonHash, input.cid, v.months, v.deadline, input.signature)).wait();
  accepted = (await sbt.tokenOf(v.owner)) === 1n;
} catch (e) {
  console.error((e as Error).message);
}
results.push(["issue() accepts the MetaMask signature and mints token 1", accepted]);
for (const [name, ok] of results) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
if (!results.every(([, ok]) => ok)) process.exitCode = 1;
