import { access, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
export async function writeDeployment(record: DeploymentRecord, target = deploymentPath(record.network)) {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(record, null, 2) + "\n", "utf8");
  await rename(temp, target);
  return target;
}

export async function readDeployment(networkName: string): Promise<DeploymentRecord> {
  const raw = await readFile(deploymentPath(networkName), "utf8");
  return JSON.parse(raw) as DeploymentRecord;
}

/**
 * Deployment guard (DECISIONS.md §11, revised 2026-11-27). Before a deployment may write `file`:
 *  - no record: proceed;
 *  - any existing record (valid, not matching the chain, or unreadable): STOP unless `force`
 *    (explicit DEPLOY_FORCE=1) — an uncertain situation is never resolved by deploying automatically;
 *  - the record check itself fails (RPC error while verifying): STOP even with `force`.
 * With `force`, the existing record is first copied to deployments/archive/ (Git-ignored) and the copy is
 * compared byte for byte; a failed backup stops the deployment. The caller checks the target network,
 * chain id and RPC health before calling this. No lock file (by decision).
 */
export type RecordState = "valid" | "mismatch" | "unreadable";

export async function guardExistingRecord(p: {
  file: string;
  force: boolean;
  /** true = matches the chain, false = does not match; throws = could not be checked (RPC) */
  isValid: (record: DeploymentRecord) => Promise<boolean>; // the parsed JSON (a career record for CareerSBT)
  archiveDir?: string;
  now?: Date;
  /** name of the force variable in messages (DEPLOY_FORCE; CAREER_FORCE for the CareerSBT record) */
  forceVar?: string;
}): Promise<{ action: "none" | "archived"; state?: RecordState; archive?: string }> {
  const forceVar = p.forceVar ?? "DEPLOY_FORCE";
  try {
    await access(p.file);
  } catch {
    return { action: "none" };
  }
  let state: RecordState;
  let record: DeploymentRecord | null = null;
  try {
    record = JSON.parse(await readFile(p.file, "utf8")) as DeploymentRecord;
  } catch {
    record = null;
  }
  if (record === null) state = "unreadable";
  else {
    let valid: boolean;
    try {
      valid = await p.isValid(record);
    } catch (e) {
      throw new Error(`Could not check ${p.file} against the chain (${(e as Error).message}); deployment stopped (also with ${forceVar}=1)`);
    }
    state = valid ? "valid" : "mismatch";
  }
  if (!p.force) {
    const why = { valid: "matches a live deployment on this chain", mismatch: "does not match this chain (e.g. the node was restarted)", unreadable: "cannot be read" }[state];
    throw new Error(`${p.file} exists and ${why}; deployment stopped. Check the situation; to replace it on purpose set ${forceVar}=1 (the old record is archived first)`);
  }
  const dir = p.archiveDir ?? path.join(path.dirname(p.file), "archive");
  await mkdir(dir, { recursive: true });
  const stamp = (p.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const archive = path.join(dir, `${path.basename(p.file, ".json")}-${stamp}-before-redeploy-${state}.json`);
  await copyFile(p.file, archive);
  const [a, b] = await Promise.all([readFile(p.file), readFile(archive)]);
  if (!a.equals(b)) throw new Error(`Backup ${archive} does not match ${p.file}; deployment stopped`);
  return { action: "archived", state, archive };
}
