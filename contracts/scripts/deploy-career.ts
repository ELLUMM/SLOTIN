/**
 * Deploys CareerSBT only (DECISIONS.md §15.7) and writes deployments/<network>.career.json. The JobEscrow
 * deployment and its record are not touched.
 *
 *  - localhost: the deployer must be the current JobEscrow admin (read from deployments/localhost.json and
 *    the chain). The contract trusts the JobEscrow record's Forwarder (checked against JobEscrow and
 *    MockToken on the chain) so that holder revocations can be gas-sponsored (DECISIONS.md §16 E1).
 *  - Existing career record (G1 policy, DECISIONS.md §11): RPC health is checked first; any existing record
 *    (valid, mismatching or unreadable) stops the deployment; with CAREER_FORCE=1 it is archived and the
 *    copy compared byte for byte first; an RPC error while checking it stops even with CAREER_FORCE=1.
 *  - isolated run (no --network: in-process Hardhat network): needs CAREER_RECORD_OUT (a temporary path);
 *    there is no JobEscrow there, so the admin check is skipped and a fresh Forwarder is deployed.
 * The contract's consent policy hash is keccak256 of shared/career/consent-policy-v1.txt.
 *
 * Usage: npm run deploy:career:local          (dev chain; only after explicit approval)
 *        CAREER_RECORD_OUT=/tmp/x.json npx hardhat run scripts/deploy-career.ts   (isolated)
 */
import hre, { network } from "hardhat";
import {
  CAREER_DOMAIN_VERSION,
  CAREER_NAME,
  CAREER_RECORD_VERSION,
  type CareerDeploymentRecord,
  careerRecordPath,
  CONSENT_POLICY_FILE,
  consentPolicyHash,
  verifyCareerDeployment,
  writeCareerRecord,
} from "./lib/career-deployment.js";
import { assertExpectedChain, EXPECTED_CHAIN_IDS, guardExistingRecord, printResults, readDeployment } from "./lib/deployment.js";

const connection = await network.create();
const { ethers, networkName } = connection;
const { chainId } = await ethers.provider.getNetwork();
const [deployer] = await ethers.getSigners();
const isolated = EXPECTED_CHAIN_IDS[networkName] === undefined;
const file = careerRecordPath(networkName);

// RPC health before anything else
const latestBlock = await ethers.provider.getBlock("latest");
if (latestBlock === null) throw new Error("RPC health check failed: no latest block");

let forwarderAddress: string;
if (isolated) {
  if (process.env.CAREER_RECORD_OUT === undefined) {
    throw new Error(`Network "${networkName}" is not a deployment target; an isolated run needs CAREER_RECORD_OUT`);
  }
  const fwd = await ethers.deployContract("ERC2771Forwarder", ["SlotInForwarder"], deployer);
  forwarderAddress = await fwd.getAddress();
  console.log(`Isolated run on "${networkName}" (chainId ${chainId}); JobEscrow admin check skipped, test Forwarder ${forwarderAddress}`);
} else {
  assertExpectedChain(networkName, chainId);
  const escrowRecord = await readDeployment(networkName);
  if (BigInt(escrowRecord.chainId) !== chainId) throw new Error("JobEscrow record is for another chain");
  const escrow = await ethers.getContractAt("JobEscrow", escrowRecord.contracts.JobEscrow.address);
  const token = await ethers.getContractAt("MockToken", escrowRecord.contracts.MockToken.address);
  const admin = await escrow.admin();
  if (admin !== deployer.address) throw new Error(`Deployer ${deployer.address} is not the JobEscrow admin ${admin}`);
  forwarderAddress = escrowRecord.contracts.Forwarder.address;
  if ((await ethers.provider.getCode(forwarderAddress)) === "0x") throw new Error(`Forwarder ${forwarderAddress} has no code`);
  const [ef, tf] = [await escrow.trustedForwarder(), await token.trustedForwarder()];
  if (ef !== forwarderAddress || tf !== forwarderAddress) throw new Error(`JobEscrow / MockToken trust ${ef} / ${tf}, not the recorded Forwarder ${forwarderAddress}`);
  console.log(`Network ${networkName} (chainId ${chainId}, block ${latestBlock.number}), deployer = JobEscrow admin ${deployer.address}, Forwarder ${forwarderAddress}`);
}

const guard = await guardExistingRecord({
  file,
  force: process.env.CAREER_FORCE === "1",
  forceVar: "CAREER_FORCE",
  isValid: async (r) => (await verifyCareerDeployment(ethers.provider, r as unknown as CareerDeploymentRecord)).every((c) => c.ok),
});
if (guard.action === "archived") console.log(`Existing record (${guard.state}) archived and checked: ${guard.archive}`);

const policyHash = await consentPolicyHash();
const sbt = await ethers.deployContract("CareerSBT", [deployer.address, policyHash, forwarderAddress], deployer);
await sbt.waitForDeployment();
// 1 block locally, 2 on a public network (backend CAREER_CONFIRMATIONS default)
const receipt = await sbt.deploymentTransaction()!.wait(networkName === "localhost" || isolated ? 1 : 2);
if (receipt === null || receipt.status !== 1) throw new Error("deployment transaction failed");
const address = await sbt.getAddress();
const artifact = await hre.artifacts.readArtifact("CareerSBT");
const record: CareerDeploymentRecord = {
  recordVersion: CAREER_RECORD_VERSION,
  network: networkName,
  chainId: Number(chainId),
  deployedAt: new Date().toISOString(),
  deployer: deployer.address,
  initialOwner: await sbt.owner(),
  address,
  deployTxHash: receipt.hash,
  deployBlock: receipt.blockNumber,
  deployBlockHash: receipt.blockHash,
  runtimeCodeHash: ethers.keccak256(await ethers.provider.getCode(address)),
  consentPolicyFile: CONSENT_POLICY_FILE,
  consentPolicyHash: policyHash,
  trustedForwarder: forwarderAddress,
  eip712Domain: { name: CAREER_NAME, version: CAREER_DOMAIN_VERSION },
  abi: [...artifact.abi],
};
console.log(`  CareerSBT ${address} (block ${record.deployBlock}, tx ${record.deployTxHash}, gas ${receipt.gasUsed})`);
console.log("Verifying against the chain:");
const ok = printResults(await verifyCareerDeployment(ethers.provider, record, policyHash, forwarderAddress));
if (!ok || record.initialOwner !== deployer.address) throw new Error("verification failed; career record NOT written");
await writeCareerRecord(file, record);
console.log(`Career deployment record written: ${file}`);
await connection.close();
