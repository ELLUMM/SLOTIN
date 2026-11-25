/**
 * Startup checks, in order; the backend starts only if all pass:
 *  1. chain and deployment record (shared runtime checks: network, chain id, deploy block hashes, code
 *     and runtime code hash, ABI vs bytecode, forwarder wiring and EIP-712 domain, constants)
 *  2. relayer account: resolvable, no admin / pending admin / employer role, not the deployer
 *  3. database bound to this deployment (bound once on a new empty database, never overwritten)
 * Only immutable deployment facts are compared with the record; mutable state (current admin, roles,
 * jobs) is never compared with the deployment-time state, so normal restarts are not blocked.
 */
import { Contract, type JsonRpcProvider } from "ethers";
import type { CheckResult, DeploymentRecord } from "../../../shared/deployment/verify.js";
import type { Env } from "../config/env.js";
import { type BindingResult, ensureDeploymentBinding } from "../db/binding.js";
import type { Db } from "../db/client.js";
import { verifyRecordAgainstChain } from "./deployment.js";
import { checkRelayerPrivileges, type EscrowRoles, resolveRelayerAddress } from "./relayer.js";

export class StartupCheckError extends Error {
  constructor(
    readonly stage: "deployment" | "relayer",
    readonly results: CheckResult[],
  ) {
    super(
      `Startup check failed (${stage}):\n${results
        .filter((r) => !r.ok)
        .map((r) => `  - ${r.name} (${r.detail})`)
        .join("\n")}`,
    );
    this.name = "StartupCheckError";
  }
}

export interface StartupReport {
  deployment: CheckResult[];
  relayerAddress: string;
  relayer: CheckResult[];
  binding: BindingResult;
}

export async function runStartupChecks(env: Env, provider: JsonRpcProvider, record: DeploymentRecord, db: Db): Promise<StartupReport> {
  const deployment = await verifyRecordAgainstChain(provider, record, env.network);
  if (!deployment.every((r) => r.ok)) throw new StartupCheckError("deployment", deployment);

  const relayerAddress = await resolveRelayerAddress(env.relayer, provider);
  const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
  const relayer = await checkRelayerPrivileges(relayerAddress, escrow as unknown as EscrowRoles, record.deployer);
  if (!relayer.every((r) => r.ok)) throw new StartupCheckError("relayer", relayer);

  const binding = await ensureDeploymentBinding(db, record, env.network);
  return { deployment, relayerAddress, relayer, binding };
}
