/** Loads the deployment record and runs the shared runtime checks against the chain. */
import { readFile } from "node:fs/promises";
import * as ethers from "ethers";
import {
  assertExpectedChain,
  type CheckResult,
  type DeploymentRecord,
  type ProviderLike,
  verifyDeployment,
} from "../../../shared/deployment/verify.js";

export type { CheckResult, DeploymentRecord };

export class DeploymentRecordError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DeploymentRecordError";
  }
}

/** Reads and parses the deployment record (contracts/deployments/<network>.json). */
export async function loadDeploymentRecord(file: string): Promise<DeploymentRecord> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    throw new DeploymentRecordError(`Deployment record not found: ${file} (deploy the contracts first)`, { cause: e });
  }
  try {
    return JSON.parse(raw) as DeploymentRecord;
  } catch (e) {
    throw new DeploymentRecordError(`Deployment record is not valid JSON: ${file}`, { cause: e });
  }
}

/**
 * Runtime checks only: compares what cannot change after deployment (chain, blocks, code and code
 * hash, ABI, forwarder wiring and domain, constants), never mutable state such as the current admin.
 */
export async function verifyRecordAgainstChain(
  provider: ProviderLike,
  record: DeploymentRecord,
  network: string,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const { chainId } = await provider.getNetwork();
  try {
    assertExpectedChain(network, chainId);
    results.push({ name: "configured network", ok: true, detail: `${network} = chainId ${chainId}` });
  } catch (e) {
    results.push({ name: "configured network", ok: false, detail: (e as Error).message });
    return results;
  }
  results.push({
    name: "record network",
    ok: record.network === network,
    detail: `record ${record.network}, configured ${network}`,
  });
  return [...results, ...(await verifyDeployment(provider, record, ethers, "runtime"))];
}
