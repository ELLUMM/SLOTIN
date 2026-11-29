import assert from "node:assert/strict";
import type { JobChain } from "../src/chain/jobs.ts";
import { unavailableJobs } from "./job-helpers.ts";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { JsonRpcProvider } from "ethers";
import type { DeploymentRecord } from "../../shared/deployment/verify.ts";
import { type AppDeps, createApp } from "../src/app.ts";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { BACKEND_ROOT, type Env, loadEnv, PUBLIC_HARDHAT_ADDRESSES, resolveSqliteUrl } from "../src/config/env.js";
import type { EmployerRoles } from "../src/chain/employer-roles.js";
import { createDb, type Db } from "../src/db/client.js";
import { EvidenceStore } from "../src/storage/evidence.js";
import { type TestCareer, testCareer } from "./career-helpers.ts";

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
  await db.credentialRevocation.deleteMany();
  await db.credentialIssuance.deleteMany();
  await db.careerItem.deleteMany();
  await db.encryptionKey.deleteMany();
  await db.relayRequest.deleteMany();
  await db.application.deleteMany();
  await db.jobPosting.deleteMany();
  await db.evidenceFile.deleteMany();
  await db.careerApplication.deleteMany();
  await db.careerContractBinding.deleteMany();
  await db.workplace.updateMany({ data: { approvedSubmissionId: null, approvedBusinessNumber: null } });
  await db.workplaceSubmission.deleteMany();
  await db.workplace.deleteMany();
  await db.walletNonce.deleteMany();
  await db.user.deleteMany();
  await db.deploymentBinding.deleteMany();
  return db;
}

// ---------------------------------------------------------------------------------------------------
// Stage 8: an HTTP app over the test database with a controllable server clock.

/** JSON response bodies are checked field by field in the tests. */
export type Json = any;

/** On-chain role reads for tests without a chain: every read fails (-> 503 CHAIN_UNAVAILABLE). */
export const unavailableRoles: EmployerRoles = {
  admin: () => Promise.reject(new Error("no chain in this test")),
  isEmployer: () => Promise.reject(new Error("no chain in this test")),
};

/** Controllable fake of the on-chain roles: `admin` and the set of employer addresses (any case). */
export interface FakeRoles {
  admin: string;
  available: boolean;
  grant(address: string): void;
  revoke(address: string): void;
  roles: EmployerRoles;
}

export function fakeRoles(admin: string, employers: string[] = []): FakeRoles {
  const set = new Set(employers.map((a) => a.toLowerCase()));
  const state: FakeRoles = {
    admin,
    available: true,
    grant: (a) => void set.add(a.toLowerCase()),
    revoke: (a) => void set.delete(a.toLowerCase()),
    roles: {
      admin: async () => {
        if (!state.available) throw new Error("node down");
        return state.admin;
      },
      isEmployer: async (a) => {
        if (!state.available) throw new Error("node down");
        return set.has(a.toLowerCase());
      },
    },
  };
  return state;
}

export interface TestApi {
  base: string;
  /** the Express app (route enumeration in the security tests) */
  app: ReturnType<typeof createApp>;
  /** private evidence storage of this app (a fresh temporary directory, removed on close) */
  store: EvidenceStore;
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
  opts: { env?: Env; record?: DeploymentRecord; relayerAddress?: string; roles?: EmployerRoles; career?: TestCareer; jobs?: JobChain; relay?: AppDeps["relay"]; history?: AppDeps["history"]; network?: AppDeps["network"]; log?: (m: string, d: unknown) => void; chainConfirmations?: number } = {},
): Promise<TestApi> {
  const env = opts.env ?? localEnv();
  const record = opts.record ?? (await loadDeploymentRecord(env.deploymentFile));
  const clock = { now: Date.now() };
  const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "slotin-evidence-test-"));
  const store = new EvidenceStore(storageRoot);
  const app = createApp({
    network: opts.network ?? "localhost",
    record,
    provider: { getBlock: () => Promise.reject(new Error("not used")) },
    signatureTtlSeconds: env.signatureTtlSeconds,
    db,
    auth: env.auth,
    relayerAddress: opts.relayerAddress ?? PUBLIC_HARDHAT_ADDRESSES[19],
    roles: opts.roles ?? unavailableRoles,
    jobs: opts.jobs ?? unavailableJobs,
    store,
    career: opts.career ?? testCareer(),
    ...(opts.relay === undefined ? {} : { relay: opts.relay }),
    ...(opts.history === undefined ? {} : { history: opts.history }),
    ...(opts.chainConfirmations === undefined ? {} : { chainConfirmations: opts.chainConfirmations }),
    now: () => clock.now,
    log: opts.log ?? (() => {}),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    app,
    store,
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
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await fs.rm(storageRoot, { recursive: true, force: true });
    },
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
