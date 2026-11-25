/**
 * Deploys MockToken, then JobEscrow(MockToken), verifies the result against the live chain and
 * writes deployments/<network>.json (atomically replacing any previous record).
 *
 * Usage (local): npm run node   (separate terminal)
 *                npm run deploy:local
 */
import hre, { network } from "hardhat";
import {
  assertExpectedChain,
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

async function deploy(name: "MockToken" | "JobEscrow", args: unknown[]): Promise<DeployedContract> {
  const contract = await ethers.deployContract(name, args, deployer);
  await contract.waitForDeployment();
  const tx = contract.deploymentTransaction();
  if (tx === null) throw new Error(`${name}: missing deployment transaction`);
  const receipt = await tx.wait();
  if (receipt === null || receipt.status !== 1) throw new Error(`${name}: deployment transaction failed`);
  const artifact = await hre.artifacts.readArtifact(name);
  const deployed: DeployedContract = {
    address: await contract.getAddress(),
    deployTxHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    abi: artifact.abi,
  };
  console.log(`  ${name} ${deployed.address} (block ${deployed.blockNumber}, tx ${deployed.deployTxHash})`);
  return deployed;
}

const mockToken = await deploy("MockToken", []);
const jobEscrow = await deploy("JobEscrow", [mockToken.address]);

const escrow = await ethers.getContractAt("JobEscrow", jobEscrow.address);
const record: DeploymentRecord = {
  network: networkName,
  chainId: Number(chainId),
  deployedAt: new Date().toISOString(),
  deployer: deployer.address,
  admin: await escrow.admin(),
  disputeWindowSeconds: Number(await escrow.DISPUTE_WINDOW()),
  // Event scanning starts here: JobEscrow emits nothing before its own deployment block.
  deployBlock: jobEscrow.blockNumber,
  deployBlockHash: jobEscrow.blockHash,
  contracts: { MockToken: mockToken, JobEscrow: jobEscrow },
};

console.log("Verifying deployment against the chain:");
const ok = printResults(await verifyDeployment(ethers.provider, record));
if (!ok || record.admin !== deployer.address) {
  throw new Error("Deployment verification failed; deployment record NOT written");
}

const file = await writeDeployment(record);
console.log(`Deployment record written: ${file}`);
await connection.close();
