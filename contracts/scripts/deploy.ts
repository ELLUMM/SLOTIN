/**
 * Deploys the OpenZeppelin ERC2771Forwarder, then MockToken(forwarder), then
 * JobEscrow(MockToken, forwarder), verifies the result against the live chain and writes
 * deployments/<network>.json (atomically replacing any previous record).
 * Guard (DECISIONS.md §11, revised): with an existing record of any kind the deployment stops unless
 * DEPLOY_FORCE=1; even then the target network / chain id, the RPC connection and the backup of the old record
 * (deployments/archive/) must succeed, otherwise it stops.
 * Isolated run (no --network, in-process Hardhat network): needs DEPLOY_RECORD_OUT (a temporary path).
 *
 * Usage (local): npm run node   (separate terminal)
 *                npm run deploy:local
 */
import hre, { network } from "hardhat";
import {
  ARTIFACT_NAMES,
  assertExpectedChain,
  type ContractName,
  deploymentPath,
  EXPECTED_CHAIN_IDS,
  FORWARDER_NAME,
  guardExistingRecord,
  RECORD_VERSION,
  type DeployedContract,
  type DeploymentRecord,
  printResults,
  verifyDeployment,
  writeDeployment,
} from "./lib/deployment.js";

const connection = await network.create();
const { ethers, networkName } = connection;

const { chainId } = await ethers.provider.getNetwork();
const isolated = EXPECTED_CHAIN_IDS[networkName] === undefined;
if (isolated) {
  if (process.env.DEPLOY_RECORD_OUT === undefined) throw new Error(`Network "${networkName}" is not a deployment target; an isolated run needs DEPLOY_RECORD_OUT`);
} else {
  assertExpectedChain(networkName, chainId); // refuses unknown networks / wrong chain ids
}
const recordFile = isolated ? process.env.DEPLOY_RECORD_OUT! : deploymentPath(networkName);

const [deployer] = await ethers.getSigners();
/** blocks to wait per deployment transaction: 1 locally, 2 on a public network (backend CHAIN_CONFIRMATIONS default) */
const CONFIRMATIONS = networkName === "localhost" || isolated ? 1 : 2;
console.log(`Network ${networkName} (chainId ${chainId}), deployer ${deployer.address}${isolated ? " (isolated run)" : ""}`);

// RPC health before anything else (also with DEPLOY_FORCE=1)
try {
  const latest = await ethers.provider.getBlock("latest");
  if (latest === null) throw new Error("no latest block");
} catch (e) {
  throw new Error(`RPC check failed (${(e as Error).message}); deployment stopped`);
}

// guard: before anything is deployed
const guard = await guardExistingRecord({
  file: recordFile,
  force: process.env.DEPLOY_FORCE === "1",
  isValid: async (r) => BigInt(r.chainId) === chainId && (await verifyDeployment(ethers.provider, r, "runtime")).every((c) => c.ok),
});
if (guard.action === "archived") console.log(`DEPLOY_FORCE=1: existing record (${guard.state}) archived and verified: ${guard.archive}`);

async function deploy(name: ContractName, args: unknown[]): Promise<DeployedContract> {
  const contract = await ethers.deployContract(ARTIFACT_NAMES[name], args, deployer);
  await contract.waitForDeployment();
  const tx = contract.deploymentTransaction();
  if (tx === null) throw new Error(`${name}: missing deployment transaction`);
  const receipt = await tx.wait(CONFIRMATIONS);
  if (receipt === null || receipt.status !== 1) throw new Error(`${name}: deployment transaction failed`);
  const artifact = await hre.artifacts.readArtifact(ARTIFACT_NAMES[name]);
  const address = await contract.getAddress();
  const deployed: DeployedContract = {
    address,
    deployTxHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    // Fingerprint of the code as deployed; the backend re-checks it at every start.
    runtimeCodeHash: ethers.keccak256(await ethers.provider.getCode(address)),
    abi: [...artifact.abi],
  };
  console.log(`  ${name} ${deployed.address} (block ${deployed.blockNumber}, tx ${deployed.deployTxHash})`);
  return deployed;
}

const forwarder = await deploy("Forwarder", [FORWARDER_NAME]);
const mockToken = await deploy("MockToken", [forwarder.address]);
const jobEscrow = await deploy("JobEscrow", [mockToken.address, forwarder.address]);

const escrow = await ethers.getContractAt("JobEscrow", jobEscrow.address);
const domain = await (await ethers.getContractAt("ERC2771Forwarder", forwarder.address)).eip712Domain();
const record: DeploymentRecord = {
  recordVersion: RECORD_VERSION,
  network: networkName,
  chainId: Number(chainId),
  deployedAt: new Date().toISOString(),
  deployer: deployer.address,
  admin: await escrow.admin(),
  disputeWindowSeconds: Number(await escrow.DISPUTE_WINDOW()),
  // Event scanning starts at the first contract of this deployment (the forwarder).
  deployBlock: forwarder.blockNumber,
  deployBlockHash: forwarder.blockHash,
  forwarderDomain: { name: domain.name, version: domain.version },
  contracts: { Forwarder: forwarder, MockToken: mockToken, JobEscrow: jobEscrow },
};

console.log("Verifying deployment against the chain:");
const ok = printResults(await verifyDeployment(ethers.provider, record, "deployment"));
if (!ok || record.admin !== deployer.address) {
  throw new Error("Deployment verification failed; deployment record NOT written");
}

const file = await writeDeployment(record, recordFile);
console.log(`Deployment record written: ${file}`);
await connection.close();
