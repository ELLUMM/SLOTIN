/**
 * DB <-> deployment binding (DECISIONS.md §11). A database belongs to exactly one deployment: chain id,
 * JobEscrow address and deploy block hash. A new, empty database is bound on first start; a binding is
 * never overwritten. Any mismatch stops the backend:
 *   localhost: reset the local database for the new deployment (dev:reset, stage 10)
 *   sepolia:   nothing is reset or redeployed automatically; an operator has to investigate
 */
import type { ChainNetwork } from "../config/env.js";
import type { DeploymentRecord } from "../../../shared/deployment/verify.js";
import type { Db } from "./client.js";

export class DeploymentBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentBindingError";
  }
}

export interface BindingResult {
  status: "bound" | "matched";
  chainId: number;
  escrowAddress: string;
  deployBlockHash: string;
}

function hint(network: ChainNetwork) {
  return network === "localhost"
    ? "Local: this database belongs to another deployment. Reset the local database for the current deployment (npm run dev:reset, stage 10) and start again."
    : "This database belongs to another deployment. Nothing is reset or redeployed automatically: check the deployment record and the database before continuing.";
}

/** Rows in tables that hold service data (a database with data but no binding is never bound). */
async function hasServiceData(db: Db) {
  const counts = await Promise.all([
    db.user.count(),
    db.workplace.count(),
    db.careerApplication.count(),
    db.jobPosting.count(),
    db.application.count(),
    db.relayRequest.count(),
  ]);
  return counts.some((c) => c > 0);
}

export async function ensureDeploymentBinding(db: Db, record: DeploymentRecord, network: ChainNetwork): Promise<BindingResult> {
  const expected = {
    chainId: record.chainId,
    escrowAddress: record.contracts.JobEscrow.address,
    deployBlockHash: record.deployBlockHash,
  };
  let status: BindingResult["status"] = "matched";
  let binding = await db.deploymentBinding.findUnique({ where: { id: 1 } });

  if (binding === null) {
    if (await hasServiceData(db)) {
      throw new DeploymentBindingError(
        `The database has data but no deployment binding; it is not bound automatically. ${hint(network)}`,
      );
    }
    try {
      binding = await db.deploymentBinding.create({ data: { id: 1, ...expected } });
      status = "bound";
    } catch {
      // bound concurrently by another process: compare with what is stored
      binding = await db.deploymentBinding.findUnique({ where: { id: 1 } });
      if (binding === null) throw new DeploymentBindingError("Could not create the deployment binding");
    }
  }

  const mismatches: string[] = [];
  if (binding.chainId !== expected.chainId) mismatches.push(`chainId ${binding.chainId} != ${expected.chainId}`);
  if (binding.escrowAddress.toLowerCase() !== expected.escrowAddress.toLowerCase()) {
    mismatches.push(`JobEscrow ${binding.escrowAddress} != ${expected.escrowAddress}`);
  }
  if (binding.deployBlockHash.toLowerCase() !== expected.deployBlockHash.toLowerCase()) {
    mismatches.push(`deployBlockHash ${binding.deployBlockHash} != ${expected.deployBlockHash}`);
  }
  if (mismatches.length > 0) {
    throw new DeploymentBindingError(`Database bound to another deployment (${mismatches.join("; ")}). ${hint(network)}`);
  }
  return { status, chainId: binding.chainId, escrowAddress: binding.escrowAddress, deployBlockHash: binding.deployBlockHash };
}
