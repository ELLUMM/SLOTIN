// Chain-integration tests of stage 9 (real grantEmployer / revokeEmployer), isolated from development:
//  - starts a NEW Hardhat node on port 8546 (never the development node on 8545), deploys fresh
//    contracts into it from the compiled artifacts inside the tests, and stops the node at the end
//  - uses data/test.db only (same guard as `npm test`) and temporary evidence storage
//  - no deployment record of the development chain is read or written; nothing is sent to Sepolia
// Usage: npm run test:chain   (compiled contract artifacts required: `cd ../contracts && npm run build`)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contracts = path.resolve(root, "..", "contracts");
const PORT = 8546;
const RPC = `http://127.0.0.1:${PORT}`;
const TEST_DB = "file:./data/test.db";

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

const logFile = path.join(os.tmpdir(), `slotin-test-chain-${process.pid}.log`);
const log = fs.openSync(logFile, "w");
const node = spawn(path.join(contracts, "node_modules", ".bin", "hardhat"), ["node", "--port", String(PORT)], {
  cwd: contracts,
  stdio: ["ignore", log, log],
  detached: true,
});
const stop = () => {
  try {
    process.kill(-node.pid, "SIGTERM");
  } catch {
    // already stopped
  }
};
process.on("exit", stop);

let status = 1;
try {
  const deadline = Date.now() + 90_000;
  while (!(await rpcAlive())) {
    if (Date.now() > deadline || node.exitCode !== null) throw new Error(`test node did not start (log: ${logFile})`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const env = { ...process.env, DATABASE_URL: TEST_DB, SLOTIN_TEST_DATABASE_URL: TEST_DB, SLOTIN_TEST_CHAIN_RPC: RPC };
  const bin = (name) => path.join(root, "node_modules", ".bin", name);
  const migrate = spawnSync(bin("prisma"), ["migrate", "deploy"], { cwd: root, env, stdio: "inherit" });
  if (migrate.status !== 0) throw new Error("prisma migrate deploy failed");
  const tests = spawnSync(bin("tsx"), ["--test", "--test-concurrency=1", ...(process.argv.length > 2 ? process.argv.slice(2) : ["test/chain/*.test.ts"])], { cwd: root, env, stdio: "inherit" });
  status = tests.status ?? 1;
} catch (e) {
  console.error(e.message);
} finally {
  stop();
}
process.exit(status);
