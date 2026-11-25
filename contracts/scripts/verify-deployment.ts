/**
 * Checks deployments/<network>.json against the live chain without changing anything.
 * Fails (exit code 1) if the record is stale, e.g. after the local node was restarted.
 *
 * Usage (local): npm run verify:local
 */
import hre, { network } from "hardhat";
import { assertExpectedChain, type CheckResult, printResults, readDeployment, verifyDeployment } from "./lib/deployment.js";

const connection = await network.create();
const { ethers, networkName } = connection;
assertExpectedChain(networkName, (await ethers.provider.getNetwork()).chainId);

const record = await readDeployment(networkName);
console.log(`Verifying deployments/${networkName}.json (deployed ${record.deployedAt}, block ${record.deployBlock}):`);
const results: CheckResult[] = await verifyDeployment(ethers.provider, record);

// The record's ABI must also match the current build, so a source change without redeploying
// (old record + new ABI, or the reverse) is caught before anything consumes the record.
for (const name of ["MockToken", "JobEscrow"] as const) {
  const current = JSON.stringify((await hre.artifacts.readArtifact(name)).abi);
  const same = JSON.stringify(record.contracts[name].abi) === current;
  results.push({ name: `${name} recorded ABI == current build`, ok: same, detail: same ? "identical" : "differs: recompile changed the ABI, redeploy" });
}
const ok = printResults(results);
await connection.close();

if (!ok) {
  console.error("Deployment record does not match the chain. Redeploy (and reset dependent data).");
  process.exitCode = 1;
} else {
  console.log("Deployment record matches the chain.");
}
