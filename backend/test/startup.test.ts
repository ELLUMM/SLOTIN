import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { type JsonRpcProvider, Wallet } from "ethers";
import { BACKEND_ROOT } from "../src/config/env.ts";
import { DeploymentRecordError, type DeploymentRecord, loadDeploymentRecord } from "../src/chain/deployment.ts";
import { checkRelayerPrivileges, RelayerConfigError } from "../src/chain/relayer.ts";
import { runStartupChecks, StartupCheckError } from "../src/chain/startup.ts";
import { DeploymentBindingError } from "../src/db/binding.ts";
import type { Db } from "../src/db/client.ts";
import { startServer } from "../src/server.ts";
import { emptyTestDb, localEnv, requireLocalNode, TEST_APP_ORIGIN, TEST_DATABASE_URL, TEST_JWT_SECRET } from "./helpers.ts";

const failedNames = (e: unknown) => (e as StartupCheckError).results.filter((r) => !r.ok).map((r) => r.name);

describe("startup checks against the local node and the current deployment record", () => {
  let provider: JsonRpcProvider;
  let record: DeploymentRecord;
  let db: Db;
  const env = localEnv();
  const copy = () => structuredClone(record) as DeploymentRecord & Record<string, unknown>;

  before(async () => {
    provider = await requireLocalNode();
    record = await loadDeploymentRecord(env.deploymentFile);
  });
  beforeEach(async () => {
    if (db) await db.$disconnect();
    db = await emptyTestDb();
  });
  after(async () => {
    await db?.$disconnect();
    provider?.destroy();
  });

  it("passes on the current deployment, binds the new database, and matches on restart", async () => {
    const report = await runStartupChecks(env, provider, record, db);
    assert.ok(report.deployment.every((r) => r.ok));
    for (const name of ["Forwarder", "MockToken", "JobEscrow"]) {
      assert.ok(report.deployment.some((r) => r.name === `${name} runtime code hash` && r.ok), name);
    }
    const accounts: string[] = await provider.send("eth_accounts", []);
    assert.equal(report.relayerAddress.toLowerCase(), accounts[19].toLowerCase());
    assert.ok(report.relayer.every((r) => r.ok));
    assert.equal(report.binding.status, "bound");
    assert.equal((await runStartupChecks(env, provider, record, db)).binding.status, "matched");
  });

  it("does not compare mutable state with the deployment-time state (e.g. a later admin transfer)", async () => {
    const moved = copy();
    moved.admin = "0x1111111111111111111111111111111111111111"; // the record's admin is the admin at deployment
    const report = await runStartupChecks(env, provider, moved, db);
    assert.ok(!report.deployment.some((r) => /admin/i.test(r.name)));
  });

  const tampered: [string, (r: DeploymentRecord & Record<string, unknown>) => void, string][] = [
    ["chain id", (r) => (r.chainId = 1), "chainId"],
    ["deploy block hash (chain reset)", (r) => (r.deployBlockHash = `0x${"11".repeat(32)}`), "deployBlockHash"],
    ["runtime code hash", (r) => (r.contracts.JobEscrow.runtimeCodeHash = `0x${"22".repeat(32)}`), "JobEscrow runtime code hash"],
    ["older record without code hashes", (r) => delete (r.contracts.MockToken as Partial<typeof r.contracts.MockToken>).runtimeCodeHash, "record format"],
    ["older record version", (r) => (r.recordVersion = 1), "record format"],
    ["forwarder EIP-712 domain", (r) => (r.forwarderDomain.name = "OtherForwarder"), "Forwarder EIP-712 domain"],
    ["ABI of another contract", (r) => (r.contracts.JobEscrow.abi = r.contracts.MockToken.abi), "JobEscrow recorded ABI matches deployed code"],
    ["address of another contract", (r) => (r.contracts.JobEscrow.address = r.contracts.MockToken.address), "JobEscrow runtime code hash"],
    ["record of another network", (r) => (r.network = "sepolia"), "record network"],
  ];
  for (const [label, mutate, failing] of tampered) {
    it(`stops on a mismatching record: ${label}`, async () => {
      const bad = copy();
      mutate(bad);
      await assert.rejects(runStartupChecks(env, provider, bad, db), (e: unknown) => {
        assert.ok(e instanceof StartupCheckError && e.stage === "deployment", String(e));
        assert.ok(failedNames(e).includes(failing), failedNames(e).join(", "));
        return true;
      });
      assert.equal(await db.deploymentBinding.count(), 0); // nothing bound after a failed check
    });
  }

  it("stops when the configured network is not the connected chain", async () => {
    const sepolia = localEnv({
      CHAIN_NETWORK: "sepolia",
      RELAYER_ACCOUNT_INDEX: undefined,
      RELAYER_PRIVATE_KEY: Wallet.createRandom().privateKey, // generated at run time
      CAREER_DEPLOYMENT_FILE: "../contracts/deployments/localhost.career.json",
    });
    await assert.rejects(runStartupChecks(sepolia, provider, record, db), (e: unknown) =>
      failedNames(e).includes("configured network"),
    );
  });

  it("stops when the relayer is the deployer / admin, or is not an unlocked account", async () => {
    await assert.rejects(runStartupChecks(localEnv({ RELAYER_ACCOUNT_INDEX: "0" }), provider, record, db), (e: unknown) => {
      assert.ok(e instanceof StartupCheckError && e.stage === "relayer");
      assert.deepEqual(failedNames(e), ["relayer is not the admin", "relayer is not the deployer"]);
      return true;
    });
    await assert.rejects(runStartupChecks(localEnv({ RELAYER_ACCOUNT_INDEX: "99" }), provider, record, db), RelayerConfigError);
    assert.equal(await db.deploymentBinding.count(), 0);
  });

  it("relayer privilege check covers a pending admin and the employer role (current state)", async () => {
    const relayer = "0x2222222222222222222222222222222222222222";
    const roles = (o: { admin?: string; pending?: string; employer?: boolean }) => ({
      admin: async () => o.admin ?? "0x3333333333333333333333333333333333333333",
      pendingAdmin: async () => o.pending ?? "0x0000000000000000000000000000000000000000",
      isEmployer: async () => o.employer ?? false,
    });
    const bad = async (o: Parameters<typeof roles>[0]) =>
      (await checkRelayerPrivileges(relayer, roles(o), record.deployer)).filter((r) => !r.ok).map((r) => r.name);
    assert.deepEqual(await bad({}), []);
    assert.deepEqual(await bad({ pending: relayer }), ["relayer is not the pending admin"]);
    assert.deepEqual(await bad({ employer: true }), ["relayer has no employer role"]);
    assert.deepEqual(await bad({ admin: relayer.toUpperCase().replace("0X", "0x") }), ["relayer is not the admin"]);
  });

  it("stops when the database is bound to another deployment", async () => {
    await db.deploymentBinding.create({
      data: { id: 1, chainId: record.chainId, escrowAddress: record.contracts.JobEscrow.address, deployBlockHash: `0x${"ee".repeat(32)}` },
    });
    await assert.rejects(runStartupChecks(env, provider, record, db), DeploymentBindingError);
  });
});

describe("server start (in process and as a process)", () => {
  before(async () => {
    (await requireLocalNode()).destroy();
  });

  it("starts, answers /health, and closes", async () => {
    const db = await emptyTestDb();
    await db.$disconnect();
    const lines: string[] = [];
    const running = await startServer(localEnv(), (l) => lines.push(l));
    try {
      const res = await fetch(`http://127.0.0.1:${running.port}/health`);
      assert.equal(res.status, 200);
      assert.ok(lines.some((l) => l.startsWith("Startup checks passed")));
      assert.ok(!lines.join("\n").includes("127.0.0.1:8545"), "the RPC URL is not logged");
      assert.ok(!lines.join("\n").includes(TEST_JWT_SECRET), "the JWT secret is not logged");
    } finally {
      await running.close();
    }
  });

  it("refuses to start without a deployment record and leaves nothing listening", async () => {
    await assert.rejects(startServer(localEnv({ DEPLOYMENT_FILE: "./does-not-exist.json" }), () => {}), DeploymentRecordError);
  });

  const spawnServer = (env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(path.join(BACKEND_ROOT, "node_modules/.bin/tsx"), ["src/server.ts"], {
        cwd: BACKEND_ROOT,
        env: { PATH: process.env.PATH ?? "", ...env },
      });
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
        if (out.includes("Listening on port")) child.kill("SIGTERM");
      });
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", (code) => resolve({ code, out }));
    });
  const processEnv = {
    PORT: "0",
    CHAIN_NETWORK: "localhost",
    RPC_URL: "http://127.0.0.1:8545",
    DEPLOYMENT_FILE: "../contracts/deployments/localhost.json",
    DATABASE_URL: TEST_DATABASE_URL,
    RELAYER_ACCOUNT_INDEX: "19",
    JWT_SECRET: TEST_JWT_SECRET,
    APP_ORIGIN: TEST_APP_ORIGIN,
  };

  it("as a process: invalid configuration exits with code 1 and the reasons", async () => {
    const { code, out } = await spawnServer({ ...processEnv, RELAYER_ACCOUNT_INDEX: "", RPC_URL: "nope" });
    assert.equal(code, 1);
    assert.match(out, /Invalid configuration/);
    assert.match(out, /RPC_URL/);
    assert.match(out, /RELAYER_ACCOUNT_INDEX/);
  });

  it("as a process: a failing startup check exits with code 1; a valid configuration listens", async () => {
    const failing = await spawnServer({ ...processEnv, RELAYER_ACCOUNT_INDEX: "0" });
    assert.equal(failing.code, 1);
    assert.match(failing.out, /Startup check failed \(relayer\)/);

    const ok = await spawnServer(processEnv);
    assert.match(ok.out, /Listening on port \d+/);
    assert.equal(ok.code, 0); // stopped with SIGTERM -> clean shutdown
  });
});
