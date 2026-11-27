import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ethers from "ethers";
import { type CareerDeploymentRecord, CONSENT_POLICY_FILE, verifyCareerDeployment as verifyWith } from "../../../shared/deployment/career.js";
import type { ProviderLike } from "../../../shared/deployment/verify.js";

export * from "../../../shared/deployment/career.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const deploymentsDir = path.join(repoRoot, "contracts", "deployments");

/** keccak256 of the exact bytes of the consent policy file. */
export async function consentPolicyHash() {
  return ethers.keccak256(await readFile(path.join(repoRoot, CONSENT_POLICY_FILE)));
}

/** deployments/<network>.career.json, or CAREER_RECORD_OUT (isolated runs write to a temporary path). */
export function careerRecordPath(networkName: string) {
  const out = process.env.CAREER_RECORD_OUT;
  if (out !== undefined && out !== "") {
    if (!out.endsWith(".json")) throw new Error("CAREER_RECORD_OUT must be a .json file path");
    return path.resolve(out);
  }
  return path.join(deploymentsDir, `${networkName}.career.json`);
}

export async function exists(file: string) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Copies an existing record to an archive/ folder next to it before it is replaced (CAREER_FORCE=1 only). */
export async function archiveRecord(file: string) {
  const dir = path.join(path.dirname(file), "archive");
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${path.basename(file, ".json")}-${new Date().toISOString().replace(/[:.]/g, "")}.json`);
  await copyFile(file, target);
  return target;
}

/** Atomic write (temp file + rename). */
export async function writeCareerRecord(file: string, record: CareerDeploymentRecord) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(record, null, 2) + "\n", "utf8");
  await rename(temp, file);
}

export async function readCareerRecord(file: string): Promise<CareerDeploymentRecord> {
  return JSON.parse(await readFile(file, "utf8")) as CareerDeploymentRecord;
}

export function verifyCareerDeployment(provider: ProviderLike, record: CareerDeploymentRecord, expectedPolicyHash?: string, expectedForwarder?: string) {
  return verifyWith(provider, record, ethers, expectedPolicyHash, expectedForwarder);
}
