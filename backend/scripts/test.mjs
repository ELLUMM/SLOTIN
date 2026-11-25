// Runs the backend tests against a separate test database (data/test.db), never the development
// database. Non-destructive setup: `prisma migrate deploy` creates test.db if needed and applies the
// migrations; tests that need an empty database clear the tables themselves (test/helpers.ts refuses
// any database other than test.db). Then node:test runs through tsx, one file at a time.
// Chain-dependent tests need a running Hardhat node with a fresh deployment (see README.md).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DB = "file:./data/test.db";
const env = { ...process.env, DATABASE_URL: TEST_DB, SLOTIN_TEST_DATABASE_URL: TEST_DB };
const bin = (name) => path.join(root, "node_modules", ".bin", name);
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, env, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

run(bin("prisma"), ["migrate", "deploy"]); // test.db only (DATABASE_URL above)
run(bin("tsx"), ["--test", "--test-concurrency=1", ...(process.argv.length > 2 ? process.argv.slice(2) : ["test/*.test.ts"])]);
