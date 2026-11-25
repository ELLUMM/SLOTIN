import assert from "node:assert/strict";
import path from "node:path";
import { JsonRpcProvider } from "ethers";
import { BACKEND_ROOT, type Env, loadEnv, resolveSqliteUrl } from "../src/config/env.js";
import { createDb, type Db } from "../src/db/client.js";

/** The only database tests may write to or clear: backend/data/test.db. */
export const TEST_DATABASE_FILE = path.join(BACKEND_ROOT, "data", "test.db");

/**
 * Throws unless `url` resolves to exactly backend/data/test.db. Guards every destructive test helper,
 * so the development database (data/local.db), a Sepolia database or any other file is never cleared.
 */
export function assertTestDatabaseUrl(url: string | undefined): string {
  if (url === undefined || !url.startsWith("file:") || resolveSqliteUrl(url) !== `file:${TEST_DATABASE_FILE}`) {
    throw new Error(`Refusing to use ${url ?? "(unset)"} in tests: only ${TEST_DATABASE_FILE} is allowed (run \`npm test\`)`);
  }
  return url;
}

/** Test database URL (set by scripts/test.mjs). */
export const TEST_DATABASE_URL = assertTestDatabaseUrl(process.env.SLOTIN_TEST_DATABASE_URL);

/** Local test configuration: Hardhat node + current local deployment record, relayer = account #19. */
export function localEnv(overrides: Record<string, string | undefined> = {}): Env {
  return loadEnv({
    PORT: "0",
    CHAIN_NETWORK: "localhost",
    RPC_URL: "http://127.0.0.1:8545",
    DEPLOYMENT_FILE: "../contracts/deployments/localhost.json",
    DATABASE_URL: TEST_DATABASE_URL,
    RELAYER_ACCOUNT_INDEX: "19",
    SIGNATURE_TTL_SECONDS: "600",
    ...overrides,
  });
}

/** Fails with instructions when the local node is not running (chain tests need node + deploy:local). */
export async function requireLocalNode(): Promise<JsonRpcProvider> {
  const provider = new JsonRpcProvider("http://127.0.0.1:8545", undefined, { staticNetwork: true, batchMaxCount: 1 });
  try {
    await provider.send("eth_chainId", []);
  } catch {
    provider.destroy();
    assert.fail("Local node not reachable: run `cd contracts && npm run node` and `npm run deploy:local` first");
  }
  return provider;
}

/** Empties every table of the test database (a brand-new database for binding tests). */
export async function emptyTestDb(url: string = TEST_DATABASE_URL): Promise<Db> {
  const db = createDb(assertTestDatabaseUrl(url)); // checked again before connecting / deleting
  await db.relayRequest.deleteMany();
  await db.application.deleteMany();
  await db.jobPosting.deleteMany();
  await db.careerDocument.deleteMany();
  await db.externalCareer.deleteMany();
  await db.workplace.deleteMany();
  await db.employerVerification.deleteMany();
  await db.walletNonce.deleteMany();
  await db.user.deleteMany();
  await db.deploymentBinding.deleteMany();
  return db;
}
