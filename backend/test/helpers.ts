import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { JsonRpcProvider } from "ethers";
import type { DeploymentRecord } from "../../shared/deployment/verify.ts";
import { createApp } from "../src/app.ts";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { BACKEND_ROOT, type Env, loadEnv, PUBLIC_HARDHAT_ADDRESSES, resolveSqliteUrl } from "../src/config/env.js";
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

/** JWT secret for this test run: generated at run time, never written to a file. */
export const TEST_JWT_SECRET = randomBytes(32).toString("hex");
export const TEST_APP_ORIGIN = "http://localhost:5173";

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
    JWT_SECRET: TEST_JWT_SECRET,
    APP_ORIGIN: TEST_APP_ORIGIN,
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

// ---------------------------------------------------------------------------------------------------
// Stage 8: an HTTP app over the test database with a controllable server clock.

/** JSON response bodies are checked field by field in the tests. */
export type Json = any;

export interface TestApi {
  base: string;
  /** server clock in ms used by the app; tests move it forward */
  clock: { now: number };
  request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Json; headers: Headers }>;
  close(): Promise<void>;
}

/**
 * Serves createApp() on a free port. `env` defaults to localEnv(); the relayer address defaults to the
 * local relayer (Hardhat account #19). /health is not used here, so no chain connection is needed.
 */
export async function startTestApi(
  db: Db,
  opts: { env?: Env; record?: DeploymentRecord; relayerAddress?: string } = {},
): Promise<TestApi> {
  const env = opts.env ?? localEnv();
  const record = opts.record ?? (await loadDeploymentRecord(env.deploymentFile));
  const clock = { now: Date.now() };
  const app = createApp({
    network: "localhost",
    record,
    provider: { getBlock: () => Promise.reject(new Error("not used")) },
    signatureTtlSeconds: env.signatureTtlSeconds,
    db,
    auth: env.auth,
    relayerAddress: opts.relayerAddress ?? PUBLIC_HARDHAT_ADDRESSES[19],
    now: () => clock.now,
    log: () => {},
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    clock,
    async request(method, path, body, headers = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text === "" ? null : JSON.parse(text), headers: res.headers };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
