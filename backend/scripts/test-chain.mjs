// Chain-integration tests, isolated from development:
//  - starts a NEW Hardhat node on port 8547 (never the development node on 8545), deploys fresh
//    contracts into it from the compiled artifacts inside the tests, and stops the node at the end
//  - uses data/test.db only (same guard as `npm test`) and temporary evidence storage
//  - no deployment record of the development chain is read or written; nothing is sent to Sepolia
//  - tests that restart the node themselves (OWN_NODE, e.g. dev:reset needs a new chain at block 0) run
//    after the shared node is stopped, with SLOTIN_TEST_OWNS_NODE=1; they start / stop their own 8547 node
// Usage: npm run test:chain [files]   (compiled contract artifacts required: `cd ../contracts && npm run build`)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contracts = path.resolve(root, "..", "contracts");
const PORT = 8547;
const RPC = `http://127.0.0.1:${PORT}`;
const TEST_DB = "file:./data/test.db";
const OWN_NODE = new Set(["test/chain/dev-reset.test.ts"]);

async function rpcAlive() {
  try {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
    return r.ok;
  } catch {
    return false;
  }
}

if (await rpcAlive()) {
  console.error(`Port ${PORT} is already serving a node; stop it first (this script only uses a node it started itself).`);
  process.exit(1);
}

const files = (process.argv.length > 2 ? process.argv.slice(2) : fs.readdirSync(path.join(root, "test", "chain")).filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/chain/${f}`)).map((f) => path.relative(root, path.resolve(root, f)));
const shared = files.filter((f) => !OWN_NODE.has(f));
const own = files.filter((f) => OWN_NODE.has(f));
const env = { ...process.env, DATABASE_URL: TEST_DB, SLOTIN_TEST_DATABASE_URL: TEST_DB, SLOTIN_TEST_CHAIN_RPC: RPC };
const bin = (name) => path.join(root, "node_modules", ".bin", name);

let node = null;
const stop = () => {
  try {
    if (node !== null) process.kill(-node.pid, "SIGTERM");
  } catch {
    // already stopped
  }
};
process.on("exit", stop);

let status = 0;
try {
  const migrate = spawnSync(bin("prisma"), ["migrate", "deploy"], { cwd: root, env, stdio: "inherit" });
  if (migrate.status !== 0) throw new Error("prisma migrate deploy failed");
  if (shared.length > 0) {
    const logFile = path.join(os.tmpdir(), `slotin-test-chain-${process.pid}.log`);
    const log = fs.openSync(logFile, "w");
    node = spawn(path.join(contracts, "node_modules", ".bin", "hardhat"), ["node", "--port", String(PORT)], { cwd: contracts, stdio: ["ignore", log, log], detached: true });
    const deadline = Date.now() + 90_000;
    while (!(await rpcAlive())) {
      if (Date.now() > deadline || node.exitCode !== null) throw new Error(`test node did not start (log: ${logFile})`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const tests = spawnSync(bin("tsx"), ["--test", "--test-concurrency=1", ...shared], { cwd: root, env, stdio: "inherit" });
    status = tests.status ?? 1;
    stop();
    node = null;
    const gone = Date.now() + 30_000;
    while (await rpcAlive()) {
      if (Date.now() > gone) throw new Error("shared test node did not stop");
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (own.length > 0) {
    const tests = spawnSync(bin("tsx"), ["--test", "--test-concurrency=1", ...own], { cwd: root, env: { ...env, SLOTIN_TEST_OWNS_NODE: "1" }, stdio: "inherit" });
    status = status || (tests.status ?? 1);
  }
} catch (e) {
  console.error(e.message);
  status = 1;
} finally {
  stop();
}
process.exit(status);
