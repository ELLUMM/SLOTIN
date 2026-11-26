/**
 * Read-only view of the on-chain employer role (stage 9). The backend never sends grantEmployer /
 * revokeEmployer: the admin does it with their own wallet. The role is read on request, never stored.
 */
import { AppError } from "../http/errors.js";

export interface EmployerRoles {
  admin(): Promise<string>;
  isEmployer(account: string): Promise<boolean>;
}

/** Runs a chain read; a failing node becomes 503 CHAIN_UNAVAILABLE. */
export async function chainRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new AppError(503, "CHAIN_UNAVAILABLE", "The blockchain node is not reachable");
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Compares the logged-in admin's linked wallet with the current on-chain admin(). */
export async function adminWalletStatus(roles: EmployerRoles, walletAddress: string | null) {
  const onchainAdmin = await chainRead(() => roles.admin());
  return { linkedWallet: walletAddress, onchainAdmin, matches: walletAddress !== null && same(walletAddress, onchainAdmin) };
}

/** Throws 403 ADMIN_WALLET_MISMATCH unless the admin's linked wallet is the current on-chain admin. */
export async function assertAdminWallet(roles: EmployerRoles, walletAddress: string | null): Promise<void> {
  if (!(await adminWalletStatus(roles, walletAddress)).matches) {
    throw new AppError(403, "ADMIN_WALLET_MISMATCH", "Your linked wallet is not the current on-chain admin");
  }
}
