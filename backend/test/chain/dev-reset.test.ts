/**
 * dev:reset and the seeds against the isolated test node (npm run test:chain, port 8547) with every path in a
 * temporary slotin-reset-test-* directory. The development node (8545), backend/data/local.db and the real
 * deployment records are never touched.
 *
 * The user's node restart is a REAL restart of the isolated 8547 node, started and stopped by this test
 * (scripts/test-chain.mjs runs it after the shared node stopped, SLOTIN_TEST_OWNS_NODE=1). The reset library
 * never restarts or resets a node. Contracts are deployed from the compiled artifacts with records in the same
 * format as the G1 scripts write, so the backend start checks run unchanged.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, getAddress, JsonRpcProvider, keccak256 } from "ethers";
import { CAREER_DOMAIN_VERSION, CAREER_NAME, CAREER_RECORD_VERSION, type CareerDeploymentRecord, CONSENT_POLICY_FILE } from "../../../shared/deployment/career.ts";
import { type DeploymentRecord, FORWARDER_NAME, RECORD_VERSION } from "../../../shared/deployment/verify.ts";
import { BACKEND_ROOT, type Env, loadEnv } from "../../src/config/env.ts";
import { createDb } from "../../src/db/client.ts";
import { CONFIRM_VALUE, type ResetInput, ResetError, runReset } from "../../scripts/lib/reset.ts";
import { runSeed, SeedError } from "../../scripts/lib/seed.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547" || process.env.SLOTIN_TEST_OWNS_NODE !== "1") throw new Error("run with `npm run test:chain` (this test owns the isolated node on port 8547)");

const CONTRACTS = path.resolve(BACKEND_ROOT, "..", "contracts");
let node: ChildProcess | null = null;
async function rpcAlive() {
  try {
    const r = await fetch(RPC!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
    return r.ok;
  } catch {
    return false;
  }
}
async function stopNode() {
  if (node !== null) {
    try {
      process.kill(-node.pid!, "SIGTERM");
    } catch {
      // already stopped
    }
    node = null;
  }
  const deadline = Date.now() + 30_000;
  while (await rpcAlive()) {
    if (Date.now() > deadline) throw new Error("test node did not stop");
    await new Promise((r) => setTimeout(r, 200));
  }
}
/** a new isolated chain (block 0): what the user does with `npm run node` before dev:reset */
async function startNode() {
  if (await rpcAlive()) throw new Error("port 8547 is already in use");
  node = spawn(path.join(CONTRACTS, "node_modules", ".bin", "hardhat"), ["node", "--port", "8547"], { cwd: CONTRACTS, stdio: "ignore", detached: true });
  const deadline = Date.now() + 90_000;
  while (!(await rpcAlive())) {
    if (Date.now() > deadline || node.exitCode !== null) throw new Error("test node did not start");
    await new Promise((r) => setTimeout(r, 300));
  }
}
process.on("exit", () => {
  if (node !== null) try { process.kill(-node.pid!, "SIGTERM"); } catch { /* stopped */ }
});

const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: unknown[]; bytecode: string };
const PASSWORD = randomBytes(12).toString("hex"); // generated per run, never printed
const atomicWrite = async (file: string, data: unknown) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, JSON.stringify(data, null, 2) + "\n");
  await fs.rename(`${file}.tmp`, file);
};

/** Deploys Forwarder, MockToken, JobEscrow and CareerSBT like the G1 scripts and writes both records. */
async function deployAll(provider: JsonRpcProvider, recordFile: string, careerFile: string) {
  const signer = await provider.getSigner(0);
  const deployer = await signer.getAddress();
  const one = async (rel: string, args: unknown[]) => {
    const a = await artifact(rel);
    const c = await (await new ContractFactory(a.abi as never, a.bytecode, signer).deploy(...args)).waitForDeployment();
    const receipt = (await c.deploymentTransaction()!.wait())!;
    const address = await c.getAddress();
    return { contract: c, abi: a.abi, entry: { address, deployTxHash: receipt.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, runtimeCodeHash: keccak256(await provider.getCode(address)), abi: a.abi } };
  };
  const fwd = await one("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json", [FORWARDER_NAME]);
  const token = await one("contracts/MockToken.sol/MockToken.json", [fwd.entry.address]);
  const escrow = await one("contracts/JobEscrow.sol/JobEscrow.json", [token.entry.address, fwd.entry.address]);
  const e = new Contract(escrow.entry.address, escrow.abi as never, provider);
  const domain = await new Contract(fwd.entry.address, fwd.abi as never, provider).getFunction("eip712Domain")();
  const record: DeploymentRecord = {
    recordVersion: RECORD_VERSION,
    network: "localhost",
    chainId: 31337,
    deployedAt: new Date().toISOString(),
    deployer,
    admin: await e.getFunction("admin")(),
    disputeWindowSeconds: Number(await e.getFunction("DISPUTE_WINDOW")()),
    deployBlock: fwd.entry.blockNumber,
    deployBlockHash: fwd.entry.blockHash,
    forwarderDomain: { name: domain[1], version: domain[2] },
    contracts: { Forwarder: fwd.entry, MockToken: token.entry, JobEscrow: escrow.entry },
  };
  const policyHash = keccak256(await fs.readFile(path.resolve(BACKEND_ROOT, "..", CONSENT_POLICY_FILE)));
  const sbt = await one("contracts/CareerSBT.sol/CareerSBT.json", [deployer, policyHash, fwd.entry.address]);
  const career: CareerDeploymentRecord = {
    recordVersion: CAREER_RECORD_VERSION,
    network: "localhost",
    chainId: 31337,
    deployedAt: new Date().toISOString(),
    deployer,
    initialOwner: deployer,
    address: sbt.entry.address,
    deployTxHash: sbt.entry.deployTxHash,
    deployBlock: sbt.entry.blockNumber,
    deployBlockHash: sbt.entry.blockHash,
    runtimeCodeHash: sbt.entry.runtimeCodeHash,
    consentPolicyFile: CONSENT_POLICY_FILE,
    consentPolicyHash: policyHash,
    trustedForwarder: fwd.entry.address,
    eip712Domain: { name: CAREER_NAME, version: CAREER_DOMAIN_VERSION },
    abi: sbt.abi,
  };
  await atomicWrite(recordFile, record);
  await atomicWrite(careerFile, career);
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** sha256-free snapshot of every file below `dir` (path -> bytes as base64). */
async function snapshot(dir: string) {
  const out: Record<string, string> = {};
  for (const e of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out[path.relative(dir, path.join(e.parentPath, e.name))] = (await fs.readFile(path.join(e.parentPath, e.name))).toString("base64");
  }
  return out;
}

describe("dev:reset and seeds (isolated node, temporary paths)", () => {
  let provider: JsonRpcProvider;
  let root: string;
  let env: Env;
  let base: ResetInput;
  const deployed: string[] = [];
  const P = () => base.paths;
  const migrateUrl = (url: string) =>
    new Promise<void>((resolve, reject) => {
      // same migration command as the reset (prisma migrate deploy on the given file)
      import("node:child_process").then(({ spawnSync }) => {
        const r = spawnSync(path.join(BACKEND_ROOT, "node_modules", ".bin", "prisma"), ["migrate", "deploy"], { cwd: BACKEND_ROOT, env: { ...process.env, DATABASE_URL: url }, encoding: "utf8" });
        if (r.status === 0) resolve();
        else reject(new Error("migrate failed"));
      });
    });

  /** "the user restarted the node": a real restart of the isolated node */
  const restartNode = async () => {
    provider?.destroy();
    await stopNode();
    await startNode();
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1 });
  };

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "slotin-reset-test-"));
    const paths = {
      databaseFile: path.join(root, "data", "local.db"),
      recordFile: path.join(root, "deployments", "localhost.json"),
      careerRecordFile: path.join(root, "deployments", "localhost.career.json"),
      storageDir: path.join(root, "storage"),
      dbArchiveDir: path.join(root, "data", "archive"),
      recordArchiveDir: path.join(root, "deployments", "archive"),
      storageArchiveDir: path.join(root, "data", "archive", "storage"),
    };
    env = loadEnv({
      PORT: String(await freePort()),
      CHAIN_NETWORK: "localhost",
      RPC_URL: RPC,
      DEPLOYMENT_FILE: paths.recordFile,
      CAREER_DEPLOYMENT_FILE: paths.careerRecordFile,
      DATABASE_URL: `file:${paths.databaseFile}`,
      RELAYER_ACCOUNT_INDEX: "19",
      JWT_SECRET: randomBytes(32).toString("hex"),
      APP_ORIGIN: "http://localhost:5173",
      STORAGE_DIR: paths.storageDir,
      IPFS_STORE: "memory",
    });
    base = {
      profile: "isolated-test",
      env,
      source: {},
      paths,
      testRoot: root,
      confirm: CONFIRM_VALUE,
      seed: "demo",
      seedPassword: PASSWORD,
      deploy: async () => {
        await deployAll(provider, paths.recordFile, paths.careerRecordFile);
        deployed.push(paths.recordFile);
      },
    };
    // an "old" development environment: deployment, database with data, evidence file
    await restartNode();
    await deployAll(provider, paths.recordFile, paths.careerRecordFile);
    await fs.mkdir(path.dirname(paths.databaseFile), { recursive: true });
    await migrateUrl(`file:${paths.databaseFile}`);
    const db = createDb(`file:${paths.databaseFile}`);
    await db.user.create({ data: { email: "old@example.test", passwordHash: "x", role: "WORKER" } });
    await db.$disconnect();
    await fs.mkdir(path.join(paths.storageDir, "evidence"), { recursive: true });
    await fs.writeFile(path.join(paths.storageDir, "evidence", "old.bin"), randomBytes(64));
  });
  after(async () => {
    provider?.destroy();
    await stopNode();
    if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
  });

  const failed = (r: Awaited<ReturnType<typeof runReset>>) => r.preflight.checks.filter((c) => !c.ok).map((c) => c.name);

  it("refuses on the old chain (not restarted): blocks > 0 and the recorded contracts exist; nothing changes", async () => {
    const before = await snapshot(root);
    await assert.rejects(runReset(base), (e: ResetError) => e.step === "checks" && /new chain/.test(e.message));
    const plan = await runReset({ ...base, confirm: undefined });
    assert.equal(plan.mode, "plan");
    assert.deepEqual(failed(plan), ["new chain: block height 0", "new chain: no code at recorded addresses"]);
    assert.deepEqual(await snapshot(root), before);
  });

  it("every refusal condition, evaluated without changing anything (plan mode on a new chain)", async () => {
    await restartNode();
    const before = await snapshot(root);
    const ok = await runReset({ ...base, confirm: undefined });
    assert.equal(ok.mode, "plan");
    assert.deepEqual(failed(ok), []);
    assert.equal(ok.preflight.targets.database.exists, true);
    assert.equal(ok.preflight.targets.database.tables?.User, 1);
    assert.equal(ok.preflight.targets.storageFiles, 1);

    const cases: [string, Partial<ResetInput>, string][] = [
      ["network", { env: { ...env, network: "sepolia" } }, "CHAIN_NETWORK = localhost"],
      ["sepolia key", { source: { RELAYER_PRIVATE_KEY: "0x" + "11".repeat(32) } }, "no Sepolia settings"],
      ["sepolia rpc", { source: { RPC_URL: "https://sepolia.example" } }, "no Sepolia settings"],
      ["wrong rpc", { env: { ...env, rpcUrl: "http://127.0.0.1:8545" } }, "isolated test node 127.0.0.1:8547"],
      ["path outside", { paths: { ...base.paths, databaseFile: path.join(BACKEND_ROOT, "data", "local.db") } }, "every path inside the test root"],
      ["not a temp root", { testRoot: BACKEND_ROOT }, "isolated test root (temporary slotin-reset-test-*)"],
      ["dev profile on test paths", { profile: "dev" }, "RPC = local node 127.0.0.1:8545"],
      ["seed kind", { seed: "full" }, "seed = basic | demo"],
      ["short password", { seedPassword: "short" }, "SEED_PASSWORD (15+ characters)"],
      ["no password", { seedPassword: undefined }, "SEED_PASSWORD (15+ characters)"],
    ];
    for (const [label, over, check] of cases) {
      const r = await runReset({ ...base, confirm: undefined, ...over });
      assert.ok(failed(r).includes(check), `${label}: ${failed(r).join(", ")}`);
      // with the confirmation value it still refuses, before any step
      await assert.rejects(runReset({ ...base, ...over }), (e: ResetError) => e.step === "checks" && e.backups.length === 0, label);
    }
    // a disallowed target never reads the chain or the files
    const devProfile = await runReset({ ...base, confirm: undefined, profile: "dev" });
    assert.ok(failed(devProfile).includes("chain checks"));
    assert.equal(devProfile.preflight.targets.database.exists, false);
    // the secret value is never part of a check detail
    const leaked = await runReset({ ...base, confirm: undefined, source: { RELAYER_PRIVATE_KEY: "0x" + "ab".repeat(32) } });
    assert.ok(!JSON.stringify(leaked).includes("ab".repeat(32)));
    assert.ok(!JSON.stringify(ok).includes(PASSWORD));

    // backend running on its port
    const server = net.createServer().listen(env.port, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const r = await runReset({ ...base, confirm: undefined });
      assert.deepEqual(failed(r), ["backend stopped"]);
    } finally {
      await new Promise((r) => server.close(r));
    }
    // a wrong confirmation value only plans
    assert.equal((await runReset({ ...base, confirm: "yes" })).mode, "plan");
    assert.deepEqual(await snapshot(root), before);
  });

  it("a failure during deployment stops at once: backups made and verified, originals untouched, no retry", async () => {
    const dbBefore = await fs.readFile(P().databaseFile);
    const storageBefore = await snapshot(P().storageDir);
    let calls = 0;
    await assert.rejects(
      runReset({ ...base, now: new Date("2026-01-01T00:00:00Z"), deploy: async () => { calls += 1; throw new Error("simulated deployment failure"); } }),
      (e: ResetError) => {
        assert.equal(e.step, "deploy");
        assert.equal(e.backups.length, 4); // database, 2 records, storage
        assert.deepEqual(e.retired, []);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.ok((await fs.readFile(P().databaseFile)).equals(dbBefore));
    assert.deepEqual(await snapshot(P().storageDir), storageBefore);
    // the database backup is a consistent copy with the same rows
    const copy = createDb(`file:${path.join(P().dbArchiveDir, "local-20260101T000000Z-before-dev-reset.db")}`);
    assert.equal(await copy.user.count({ where: { email: "old@example.test" } }), 1);
    await copy.$disconnect();
  });

  it("a failure after the originals were moved keeps them byte for byte in the archive", async () => {
    await restartNode();
    const dbBefore = await fs.readFile(P().databaseFile);
    const storageBefore = await snapshot(P().storageDir);
    await assert.rejects(
      runReset({ ...base, now: new Date("2026-01-02T00:00:00Z"), migrate: async () => { throw new Error("simulated migration failure"); } }),
      (e: ResetError) => e.step === "migrate" && e.retired.length === 2,
    );
    assert.ok((await fs.readFile(path.join(P().dbArchiveDir, "local-20260102T000000Z-retired.db"))).equals(dbBefore));
    assert.deepEqual(await snapshot(path.join(P().storageArchiveDir, "storage-20260102T000000Z-retired")), storageBefore);
    // put the old files back for the next case (the developer would do the same from the archive)
    await fs.rename(path.join(P().dbArchiveDir, "local-20260102T000000Z-retired.db"), P().databaseFile);
    await fs.rename(path.join(P().storageArchiveDir, "storage-20260102T000000Z-retired"), P().storageDir);
  });

  it("full reset with the demo seed: verified backups, new bound database, accounts, workplaces, roles, tokens", async () => {
    await restartNode();
    const oldRecord = await fs.readFile(P().recordFile);
    const lines: string[] = [];
    const r = await runReset({ ...base, now: new Date("2026-01-03T00:00:00Z"), log: (l) => lines.push(l) });
    assert.equal(r.mode, "executed");
    assert.equal(r.backups.length, 4);
    assert.ok((await fs.readFile(path.join(P().recordArchiveDir, "localhost-20260103T000000Z-before-dev-reset.json"))).equals(oldRecord));
    assert.equal(r.verification?.binding, "matched");
    assert.ok(!lines.join("\n").includes(PASSWORD));

    const db = createDb(`file:${P().databaseFile}`);
    try {
      const users = await db.user.findMany({ orderBy: { id: "asc" } });
      assert.deepEqual(users.map((u) => [u.email, u.role]), [
        ["admin@slotin.test", "ADMIN"],
        ["employer1@slotin.test", "EMPLOYER"],
        ["employer2@slotin.test", "EMPLOYER"],
        ["worker1@slotin.test", "WORKER"],
        ["worker2@slotin.test", "WORKER"],
        ["worker3@slotin.test", "WORKER"],
      ]);
      assert.ok(users.every((u) => u.walletAddress !== null && !u.passwordHash.includes(PASSWORD)));
      const accounts: string[] = await provider.send("eth_accounts", []);
      assert.equal(users[0].walletAddress, getAddress(accounts[0])); // stored checksummed
      const subs = await db.workplaceSubmission.findMany({ where: { status: "APPROVED" } });
      assert.deepEqual(subs.map((s) => s.workCategoryCode).sort(), [1, 2, 3]);
      assert.equal(await db.workplace.count({ where: { approvedSubmissionId: { not: null } } }), 3);
      assert.equal(await db.deploymentBinding.count(), 1);
      assert.equal(await db.careerContractBinding.count(), 1);
      assert.equal(await db.user.count({ where: { email: "old@example.test" } }), 0);
      assert.equal(await db.evidenceFile.count(), 0);
      // the chain: employer roles and test tokens
      const record = JSON.parse(await fs.readFile(P().recordFile, "utf8")) as DeploymentRecord;
      const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
      const token = new Contract(record.contracts.MockToken.address, record.contracts.MockToken.abi as never, provider);
      for (const u of users) {
        const employer = u.role === "EMPLOYER";
        assert.equal(await escrow.getFunction("isEmployer")(u.walletAddress), employer, u.email);
        assert.equal(await token.getFunction("balanceOf")(u.walletAddress), employer ? 1000n * 10n ** 18n : 0n, u.email);
      }
      // a second seed into the same database is refused
      await assert.rejects(
        runSeed({ kind: "demo", db, provider, rpcUrl: RPC, databaseUrl: `file:${P().databaseFile}`, record, careerRecord: JSON.parse(await fs.readFile(P().careerRecordFile, "utf8")), password: PASSWORD }),
        (e: SeedError) => /already has accounts/.test(e.message),
      );
    } finally {
      await db.$disconnect();
    }
    // no evidence storage after the reset; the old one is in the archive
    await assert.rejects(fs.access(P().storageDir));
    assert.equal(Object.keys(await snapshot(path.join(P().storageArchiveDir, "storage-20260103T000000Z-retired"))).length, 1);
    // running it again without restarting the node is refused
    await assert.rejects(runReset({ ...base, now: new Date("2026-01-04T00:00:00Z") }), (e: ResetError) => e.step === "checks");
  });

  it("basic seed: only the admin account, no chain transactions", async () => {
    await restartNode();
    const r = await runReset({ ...base, seed: "basic", now: new Date("2026-01-05T00:00:00Z") });
    assert.equal(r.mode, "executed");
    assert.deepEqual(r.seed?.accounts.map((a) => [a.email, a.role, a.hardhatIndex]), [["admin@slotin.test", "ADMIN", 0]]);
    assert.deepEqual(r.seed?.employerRoles, []);
    assert.equal(Number(await provider.send("eth_blockNumber", [])), 4); // the 4 deployments only
  });
});
