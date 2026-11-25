/**
 * Deploys the OpenZeppelin ERC2771Forwarder, then MockToken(forwarder), then
 * JobEscrow(MockToken, forwarder), verifies the result against the live chain and writes
 * deployments/<network>.json (atomically replacing any previous record).
 * Run it once per deployment: a second run deploys again and replaces the record.
 *
 * Usage (local): npm run node   (separate terminal)
 *                npm run deploy:local
 */
import hre, { network } from "hardhat";
import {
  ARTIFACT_NAMES,
  assertExpectedChain,
  type ContractName,
  FORWARDER_NAME,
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
assertExpectedChain(networkName, chainId); // refuses unknown networks / wrong chain ids

const [deployer] = await ethers.getSigners();
console.log(`Network ${networkName} (chainId ${chainId}), deployer ${deployer.address}`);

async function deploy(name: ContractName, args: unknown[]): Promise<DeployedContract> {
  const contract = await ethers.deployContract(ARTIFACT_NAMES[name], args, deployer);
  await contract.waitForDeployment();
  const tx = contract.deploymentTransaction();
  if (tx === null) throw new Error(`${name}: missing deployment transaction`);
  const receipt = await tx.wait();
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

const file = await writeDeployment(record);
console.log(`Deployment record written: ${file}`);
await connection.close();
