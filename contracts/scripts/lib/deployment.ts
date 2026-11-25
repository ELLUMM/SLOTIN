import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ethers from "ethers";
import {
  type DeploymentRecord,
  type ProviderLike,
  type VerifyMode,
  verifyDeployment as verifyWith,
} from "../../../shared/deployment/verify.js";

// Record format, constants and the verification logic live in shared/ (also used by the backend).
export {
  ARTIFACT_NAMES,
  assertExpectedChain,
  type CheckResult,
  CONTRACT_NAMES,
  type ContractName,
  type DeployedContract,
  type DeploymentRecord,
  EXPECTED_CHAIN_IDS,
  FORWARDER_NAME,
  printResults,
  RECORD_VERSION,
} from "../../../shared/deployment/verify.js";

/** verifyDeployment from shared/, bound to this package's ethers. Defaults to the "runtime" checks. */
export function verifyDeployment(provider: ProviderLike, record: DeploymentRecord, mode: VerifyMode = "runtime") {
  return verifyWith(provider, record, ethers, mode);
}

const deploymentsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "deployments");

export function deploymentPath(networkName: string) {
  return path.join(deploymentsDir, `${networkName}.json`);
}

/**
 * Replaces the whole record atomically (write temp file, then rename). Nothing from a previous
 * deployment is merged or kept, so old and new deployment information can never be mixed.
 */
export async function writeDeployment(record: DeploymentRecord) {
  await mkdir(deploymentsDir, { recursive: true });
  const target = deploymentPath(record.network);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(record, null, 2) + "\n", "utf8");
  await rename(temp, target);
  return target;
}

export async function readDeployment(networkName: string): Promise<DeploymentRecord> {
  const raw = await readFile(deploymentPath(networkName), "utf8");
  return JSON.parse(raw) as DeploymentRecord;
}
