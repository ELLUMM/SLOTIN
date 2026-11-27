/**
 * CareerSBT startup check (DECISIONS.md §15.7): the career deployment record must match the chain (shared
 * checks: chainId, deploy block hash, runtime code hash, ABI, name / symbol, EIP-712 domain, policy hash =
 * the policy file, trusted forwarder = the JobEscrow record's Forwarder), be on the same chain as the JobEscrow record, and the database is bound to exactly one
 * CareerSBT (bound once on first start, never overwritten; a mismatch stops the backend).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as ethers from "ethers";
import { type CareerDeploymentRecord, CONSENT_POLICY_FILE, verifyCareerDeployment } from "../../../shared/deployment/career.js";
import type { CheckResult, DeploymentRecord } from "../../../shared/deployment/verify.js";
import { BACKEND_ROOT } from "../config/env.js";
import type { Db } from "../db/client.js";

export class CareerStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CareerStartupError";
  }
}

export async function loadCareerRecord(file: string): Promise<CareerDeploymentRecord> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as CareerDeploymentRecord;
  } catch (e) {
    throw new CareerStartupError(`Cannot read the CareerSBT deployment record ${file}: ${(e as Error).message} (deploy it with contracts: npm run deploy:career:local)`);
  }
}

export async function checkCareerDeployment(
  provider: ethers.JsonRpcProvider,
  record: CareerDeploymentRecord,
  escrowRecord: DeploymentRecord,
  db: Db,
): Promise<{ checks: CheckResult[]; binding: "bound" | "matched" }> {
  const policyHash = ethers.keccak256(await readFile(path.resolve(BACKEND_ROOT, "..", CONSENT_POLICY_FILE)));
  const checks = await verifyCareerDeployment(provider, record, ethers, policyHash, escrowRecord.contracts.Forwarder.address);
  checks.push({ name: "same chain as JobEscrow record", ok: record.chainId === escrowRecord.chainId, detail: `${record.chainId} / ${escrowRecord.chainId}` });
  if (!checks.every((c) => c.ok)) {
    throw new CareerStartupError(`CareerSBT check failed:\n${checks.filter((c) => !c.ok).map((c) => `  - ${c.name} (${c.detail})`).join("\n")}`);
  }
  const expected = { chainId: record.chainId, address: record.address, deployBlockHash: record.deployBlockHash };
  let binding = await db.careerContractBinding.findUnique({ where: { id: 1 } });
  let status: "bound" | "matched" = "matched";
  if (binding === null) {
    try {
      binding = await db.careerContractBinding.create({ data: { id: 1, ...expected } });
      status = "bound";
    } catch {
      binding = await db.careerContractBinding.findUnique({ where: { id: 1 } });
      if (binding === null) throw new CareerStartupError("Could not create the CareerSBT binding");
    }
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (binding.chainId !== expected.chainId || !same(binding.address, expected.address) || !same(binding.deployBlockHash, expected.deployBlockHash)) {
    throw new CareerStartupError(
      `Database bound to another CareerSBT (${binding.address} on chain ${binding.chainId}); the record says ${expected.address}. Nothing is rebound automatically.`,
    );
  }
  return { checks, binding: status };
}
