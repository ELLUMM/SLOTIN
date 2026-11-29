/**
 * dev reset / seed helpers without a chain: where seeding (and the signature-free wallet link) is allowed,
 * fictitious business numbers, the seed plan. The full reset runs in test/chain/dev-reset.test.ts.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BACKEND_ROOT, PUBLIC_HARDHAT_ADDRESSES } from "../src/config/env.ts";
import { hasValidCheckDigit } from "../src/modules/workplaces/business-number.ts";
import { assertSeedTarget, DEV_RPC_URLS, fictitiousBusinessNumber, isIsolatedTestRoot, SEED_ACCOUNTS, TEST_RPC_URL } from "../scripts/lib/seed.ts";

const tmp = (name: string) => path.join(os.tmpdir(), name);

describe("dev seed helpers", () => {
  it("seeding is allowed only on the local chain with data/local.db or the isolated test node with a temporary database", () => {
    const local = `file:${path.join(BACKEND_ROOT, "data", "local.db")}`;
    assertSeedTarget({ rpcUrl: "http://127.0.0.1:8545", databaseUrl: local });
    assertSeedTarget({ rpcUrl: "http://localhost:8545/", databaseUrl: "file:./data/local.db" });
    assertSeedTarget({ rpcUrl: "http://127.0.0.1:8547", databaseUrl: `file:${tmp("slotin-reset-test-abc/local.db")}` });
    assertSeedTarget({ rpcUrl: "http://127.0.0.1:8547", databaseUrl: `file:${tmp("slotin-reset-test-abc/data/local.db")}` });
    const refused: [string, string][] = [
      ["https://sepolia.example/v3/key", local],
      ["http://127.0.0.1:8545", "file:./data/sepolia.db"],
      ["http://127.0.0.1:8545", "file:./data/test.db"],
      ["http://127.0.0.1:8545", `file:${tmp("slotin-reset-test-abc/local.db")}`], // dev node with a temp DB
      ["http://127.0.0.1:8547", local], // test node with the dev DB
      ["http://127.0.0.1:8547", `file:${tmp("other/local.db")}`],
      ["http://10.0.0.5:8545", local],
    ];
    for (const [rpcUrl, databaseUrl] of refused) assert.throws(() => assertSeedTarget({ rpcUrl, databaseUrl }), /only allowed/, `${rpcUrl} ${databaseUrl}`);
  });

  it("isolated test roots are direct temporary children named slotin-reset-test-*", () => {
    assert.equal(isIsolatedTestRoot(tmp("slotin-reset-test-x1")), true);
    assert.equal(isIsolatedTestRoot(tmp("slotin-reset-test-x1/nested")), false);
    assert.equal(isIsolatedTestRoot(tmp("other")), false);
    assert.equal(isIsolatedTestRoot(BACKEND_ROOT), false);
  });

  it("fictitious business numbers pass the check digit; the plan uses distinct accounts, categories and numbers", () => {
    const all = SEED_ACCOUNTS.demo.flatMap((a) => a.workplaces ?? []);
    const numbers = all.map((w) => fictitiousBusinessNumber(w.businessPrefix));
    assert.ok(numbers.every(hasValidCheckDigit));
    assert.equal(new Set(numbers).size, numbers.length);
    assert.deepEqual(all.map((w) => w.workCategoryCode).sort(), [1, 2, 3]);
    assert.ok(all.every((w) => w.name.startsWith("가상") && w.address.includes("가상 주소")));
    const indexes = SEED_ACCOUNTS.demo.map((a) => a.hardhatIndex);
    assert.equal(new Set(indexes).size, indexes.length);
    assert.ok(!indexes.includes(19), "the relayer account (#19) is never a seed wallet");
    assert.ok(indexes.every((i) => PUBLIC_HARDHAT_ADDRESSES[i] !== undefined));
    assert.deepEqual(SEED_ACCOUNTS.basic.map((a) => [a.email, a.role, a.hardhatIndex]), [["admin@slotin.test", "ADMIN", 0]]);
    assert.ok(SEED_ACCOUNTS.demo.every((a) => a.email.endsWith("@slotin.test")));
    assert.throws(() => fictitiousBusinessNumber("12345"));
  });
});

describe("isolated test node port", () => {
  it("one port everywhere (runner, seed / reset guard, every chain test), never the development node's", () => {
    const port = new URL(TEST_RPC_URL).port;
    assert.notEqual(port, "8545");
    assert.ok(DEV_RPC_URLS.every((u) => new URL(u).port !== port));
    const runner = fs.readFileSync(path.join(BACKEND_ROOT, "scripts", "test-chain.mjs"), "utf8");
    assert.match(runner, new RegExp(`const PORT = ${port};`));
    const dir = path.join(BACKEND_ROOT, "test", "chain");
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".test.ts"))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      const guarded = [...text.matchAll(/new URL\(RPC\)\.port !== "([0-9]+)"/g)].map((m) => m[1]);
      assert.deepEqual(guarded, [port], f);
    }
  });
});
