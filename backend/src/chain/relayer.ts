/**
 * The relayer (gas-sponsoring) account: resolved at startup and checked to hold no privileges.
 * Stage 7 only resolves the address and checks it; submitting transactions comes in stage 12.
 *   localhost: an unlocked account of the Hardhat node, chosen by index (no key stored anywhere)
 *   sepolia:   a dedicated gas-only private key from the environment (public Hardhat keys refused)
 */
import { getAddress, type JsonRpcProvider, Wallet } from "ethers";
import type { CheckResult } from "../../../shared/deployment/verify.js";
import type { Relayer } from "../config/env.js";

export class RelayerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayerConfigError";
  }
}

/** Address of the configured relayer account. */
export async function resolveRelayerAddress(relayer: Relayer, provider: Pick<JsonRpcProvider, "send">): Promise<string> {
  if (relayer.kind === "private-key") return new Wallet(relayer.privateKey).address;
  const accounts: string[] = await provider.send("eth_accounts", []);
  if (relayer.index >= accounts.length) {
    throw new RelayerConfigError(
      `RELAYER_ACCOUNT_INDEX ${relayer.index} is not an unlocked account of the node (it has ${accounts.length})`,
    );
  }
  return getAddress(accounts[relayer.index]);
}

/** The escrow views the privilege check needs (an ethers Contract of JobEscrow satisfies it). */
export interface EscrowRoles {
  admin(): Promise<string>;
  pendingAdmin(): Promise<string>;
  isEmployer(account: string): Promise<boolean>;
}

/**
 * The relayer must hold no privilege: not the current admin, not a pending admin, no employer role,
 * and not the deployer. These are current-state checks (not compared with the deployment-time state).
 */
export async function checkRelayerPrivileges(
  relayer: string,
  escrow: EscrowRoles,
  deployer: string,
): Promise<CheckResult[]> {
  const [admin, pending, employer] = await Promise.all([escrow.admin(), escrow.pendingAdmin(), escrow.isEmployer(relayer)]);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return [
    { name: "relayer is not the admin", ok: !same(relayer, admin), detail: `admin ${admin}` },
    { name: "relayer is not the pending admin", ok: !same(relayer, pending), detail: `pendingAdmin ${pending}` },
    { name: "relayer has no employer role", ok: !employer, detail: `isEmployer ${employer}` },
    { name: "relayer is not the deployer", ok: !same(relayer, deployer), detail: `deployer ${deployer}` },
  ];
}
