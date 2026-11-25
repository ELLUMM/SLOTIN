import assert from "node:assert/strict";
import { JsonRpcProvider } from "ethers";
import { type Env, loadEnv } from "../src/config/env.js";
import { createDb, type Db } from "../src/db/client.js";

/** Test database only (set by scripts/test.mjs); refuses anything else so dev data is never touched. */
export const TEST_DATABASE_URL = (() => {
  const url = process.env.SLOTIN_TEST_DATABASE_URL;
  assert.ok(url !== undefined && /test\.db$/.test(url), "run the tests with `npm test` (uses data/test.db)");
  return url;
})();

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
export async function emptyTestDb(): Promise<Db> {
  const db = createDb(TEST_DATABASE_URL);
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
