/**
 * Development seeds (DECISIONS.md §16, dev reset / seed). Run by `npm run dev:reset` on a NEW, EMPTY local
 * database right after the deployment binding was created; never on a database that already has accounts.
 *
 *   basic: the ADMIN account (wallet = Hardhat #0, the JobEscrow admin and CareerSBT owner)
 *   demo:  basic + 2 EMPLOYER and 3 WORKER accounts (Hardhat #1–#5), 3 approved workplaces in different
 *          categories (fictitious names, addresses and business numbers), the on-chain employer role
 *          (grantEmployer sent by node account #0) and test tokens (MockToken.faucet from each employer)
 *
 * Not seeded (by decision): CareerSBT credentials, worker encryption keys, trades. They are created with the
 * real service functions during integration testing and demo preparation.
 *
 * Wallets are linked WITHOUT the SIWE signature step. This exists only here: the target must be the local
 * chain (31337) with backend/data/local.db, or the isolated test node (port 8546) with a temporary database
 * (assertSeedTarget). No API route, signup path or Sepolia code path can do it.
 * The common password comes from SEED_PASSWORD (15+ characters); it is never printed, logged or stored in
 * plain text.
 */
import os from "node:os";
import path from "node:path";
import { Contract, getAddress, type JsonRpcProvider } from "ethers";
import type { CareerDeploymentRecord } from "../../../shared/deployment/career.ts";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import { hashPassword, passwordProblem } from "../../src/auth/password.ts";
import { BACKEND_ROOT, PUBLIC_HARDHAT_ADDRESSES, resolveSqliteUrl } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { hasValidCheckDigit } from "../../src/modules/workplaces/business-number.ts";

export type SeedKind = "basic" | "demo";
export const SEED_KINDS: readonly SeedKind[] = ["basic", "demo"];

export interface SeedWorkplace {
  name: string;
  address: string;
  workCategoryCode: number;
  /** fictitious; 9 digits, the check digit is computed */
  businessPrefix: string;
}
export interface SeedAccount {
  email: string;
  role: "ADMIN" | "EMPLOYER" | "WORKER";
  /** Hardhat node account index whose address is linked as the wallet */
  hardhatIndex: number;
  workplaces?: SeedWorkplace[];
}

const ADMIN: SeedAccount = { email: "admin@slotin.test", role: "ADMIN", hardhatIndex: 0 };

export const SEED_ACCOUNTS: Record<SeedKind, SeedAccount[]> = {
  basic: [ADMIN],
  demo: [
    ADMIN,
    {
      email: "employer1@slotin.test",
      role: "EMPLOYER",
      hardhatIndex: 1,
      workplaces: [
        { name: "가상 카페 데모점", address: "서울특별시 가상구 데모로 11 (가상 주소)", workCategoryCode: 1, businessPrefix: "901810001" },
        { name: "가상 편의점 데모점", address: "서울특별시 가상구 데모로 12 (가상 주소)", workCategoryCode: 3, businessPrefix: "901810002" },
      ],
    },
    {
      email: "employer2@slotin.test",
      role: "EMPLOYER",
      hardhatIndex: 2,
      workplaces: [{ name: "가상 음식점 데모점", address: "서울특별시 가상구 데모로 21 (가상 주소)", workCategoryCode: 2, businessPrefix: "901820001" }],
    },
    { email: "worker1@slotin.test", role: "WORKER", hardhatIndex: 3 },
    { email: "worker2@slotin.test", role: "WORKER", hardhatIndex: 4 },
    { email: "worker3@slotin.test", role: "WORKER", hardhatIndex: 5 },
  ],
};

/** 9 digits + the computed check digit (fictitious numbers that pass the format check). */
export function fictitiousBusinessNumber(prefix9: string): string {
  if (!/^[0-9]{9}$/.test(prefix9)) throw new Error("business number prefix must be 9 digits");
  for (let d = 0; d <= 9; d++) if (hasValidCheckDigit(prefix9 + d)) return prefix9 + d;
  throw new Error("no check digit"); // unreachable: one digit always fits
}

export class SeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedError";
  }
}

/** Isolated test targets: a temporary directory named slotin-reset-test-* and the test node on 127.0.0.1:8546. */
export function isIsolatedTestRoot(dir: string) {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith("slotin-reset-test-");
}

export const DEV_RPC_URLS = ["http://127.0.0.1:8545", "http://localhost:8545"];
export const TEST_RPC_URL = "http://127.0.0.1:8546";
export const DEV_DATABASE_FILE = path.join(BACKEND_ROOT, "data", "local.db");

const sqliteFile = (url: string) => resolveSqliteUrl(url).slice("file:".length);

/**
 * The only places where seeding (and the signature-free wallet link) is allowed:
 *   development: RPC 127.0.0.1:8545 / localhost:8545 and backend/data/local.db
 *   isolated test: RPC 127.0.0.1:8546 and a database inside a slotin-reset-test-* temporary directory
 * The chain id must be 31337 in both cases (checked by the caller against the node).
 */
export function assertSeedTarget(p: { rpcUrl: string; databaseUrl: string }) {
  const rpc = p.rpcUrl.replace(/\/+$/, "");
  const file = sqliteFile(p.databaseUrl);
  const dev = DEV_RPC_URLS.includes(rpc) && file === DEV_DATABASE_FILE;
  // any ancestor directory is a slotin-reset-test-* temporary root
  let dir = path.dirname(file);
  let inTestRoot = false;
  while (!inTestRoot && dir !== path.dirname(dir)) {
    inTestRoot = isIsolatedTestRoot(dir);
    dir = path.dirname(dir);
  }
  const test = rpc === TEST_RPC_URL && inTestRoot;
  if (!dev && !test) throw new SeedError("seeding is only allowed on the local chain with backend/data/local.db (or the isolated test node with a temporary database)");
}

export interface SeedResult {
  kind: SeedKind;
  accounts: { email: string; role: string; wallet: string; hardhatIndex: number }[];
  workplaces: { owner: string; name: string; workCategoryCode: number; businessNumber: string }[];
  employerRoles: { wallet: string; granted: boolean }[];
  tokens: { wallet: string; balance: string }[];
}

/**
 * Seeds `kind` into the empty, bound database `db` (see the file comment). Order: every check first, then the
 * database rows in one transaction, then the chain transactions. A failure stops at once; nothing is retried.
 */
export async function runSeed(p: {
  kind: SeedKind;
  db: Db;
  provider: JsonRpcProvider;
  rpcUrl: string;
  databaseUrl: string;
  record: DeploymentRecord;
  careerRecord: CareerDeploymentRecord;
  password: string | undefined;
  log?: (line: string) => void;
}): Promise<SeedResult> {
  const log = p.log ?? (() => {});
  if (!SEED_KINDS.includes(p.kind)) throw new SeedError(`unknown seed "${String(p.kind)}" (basic | demo)`);
  assertSeedTarget(p);
  const problem = passwordProblem(p.password ?? "");
  if (problem !== null) throw new SeedError(`SEED_PASSWORD ${problem}`); // the value itself is never shown
  if (Number((await p.provider.getNetwork()).chainId) !== 31337) throw new SeedError("not the local chain (31337)");

  const plan = SEED_ACCOUNTS[p.kind];
  const nodeAccounts: string[] = await p.provider.send("eth_accounts", []);
  for (const a of plan) {
    const expected = PUBLIC_HARDHAT_ADDRESSES[a.hardhatIndex];
    if (nodeAccounts[a.hardhatIndex] === undefined || getAddress(nodeAccounts[a.hardhatIndex]) !== getAddress(expected)) {
      throw new SeedError(`node account #${a.hardhatIndex} is not the default Hardhat account (unlocked default node required)`);
    }
  }
  const binding = await p.db.deploymentBinding.findUnique({ where: { id: 1 } });
  if (binding === null || binding.escrowAddress.toLowerCase() !== p.record.contracts.JobEscrow.address.toLowerCase()) {
    throw new SeedError("the database is not bound to this deployment (start checks must run first)");
  }
  if ((await p.db.user.count()) > 0 || (await p.db.workplace.count()) > 0) throw new SeedError("the database already has accounts; seeds only go into a new, empty database");

  const escrowAdmin = new Contract(p.record.contracts.JobEscrow.address, p.record.contracts.JobEscrow.abi as never, await p.provider.getSigner(0));
  const career = new Contract(p.careerRecord.address, p.careerRecord.abi as never, p.provider);
  const adminWallet = getAddress(nodeAccounts[0]);
  if (getAddress(await escrowAdmin.getFunction("admin")()) !== adminWallet) throw new SeedError("node account #0 is not the JobEscrow admin");
  if (getAddress(await career.getFunction("owner")()) !== adminWallet) throw new SeedError("node account #0 is not the CareerSBT owner");

  // --- database rows (one transaction) ---
  const passwordHash = await hashPassword(p.password!);
  const now = new Date();
  const result: SeedResult = { kind: p.kind, accounts: [], workplaces: [], employerRoles: [], tokens: [] };
  await p.db.$transaction(async (tx) => {
    const ids = new Map<string, number>();
    for (const a of plan) {
      const wallet = getAddress(nodeAccounts[a.hardhatIndex]);
      // signature-free wallet link: local seed only (assertSeedTarget above)
      const u = await tx.user.create({ data: { email: a.email, passwordHash, role: a.role, walletAddress: wallet, walletLinkedAt: now } });
      ids.set(a.email, u.id);
      result.accounts.push({ email: a.email, role: a.role, wallet, hardhatIndex: a.hardhatIndex });
    }
    const adminId = ids.get(ADMIN.email)!;
    for (const a of plan) {
      for (const w of a.workplaces ?? []) {
        const businessNumber = fictitiousBusinessNumber(w.businessPrefix);
        const created = await tx.workplace.create({ data: { ownerId: ids.get(a.email)!, businessNumber } });
        const sub = await tx.workplaceSubmission.create({
          data: { workplaceId: created.id, name: w.name, address: w.address, workCategoryCode: w.workCategoryCode, status: "APPROVED", reviewedById: adminId, reviewedAt: now },
        });
        await tx.workplace.update({ where: { id: created.id }, data: { approvedSubmissionId: sub.id, approvedBusinessNumber: businessNumber } });
        result.workplaces.push({ owner: a.email, name: w.name, workCategoryCode: w.workCategoryCode, businessNumber });
      }
    }
  });
  log(`seed ${p.kind}: ${result.accounts.length} accounts, ${result.workplaces.length} approved workplaces`);

  // --- chain: employer role and test tokens (demo only) ---
  for (const a of plan.filter((x) => x.role === "EMPLOYER")) {
    const wallet = getAddress(nodeAccounts[a.hardhatIndex]);
    if (!(await escrowAdmin.getFunction("isEmployer")(wallet))) {
      const receipt = await (await escrowAdmin.getFunction("grantEmployer")(wallet)).wait();
      if (receipt?.status !== 1) throw new SeedError(`grantEmployer(${wallet}) failed`);
    }
    const granted = (await escrowAdmin.getFunction("isEmployer")(wallet)) as boolean;
    if (!granted) throw new SeedError(`employer role of ${wallet} not visible on the chain`);
    result.employerRoles.push({ wallet, granted });
    const token = new Contract(p.record.contracts.MockToken.address, p.record.contracts.MockToken.abi as never, await p.provider.getSigner(a.hardhatIndex));
    const receipt = await (await token.getFunction("faucet")()).wait();
    if (receipt?.status !== 1) throw new SeedError(`faucet for ${wallet} failed`);
    result.tokens.push({ wallet, balance: ((await token.getFunction("balanceOf")(wallet)) as bigint).toString() });
  }
  if (result.employerRoles.length > 0) log(`seed ${p.kind}: employer role granted to ${result.employerRoles.length} wallets, faucet sent`);
  return result;
}
