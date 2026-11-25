import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import type { DeploymentRecord } from "../../shared/deployment/verify.ts";
import { DeploymentBindingError, ensureDeploymentBinding } from "../src/db/binding.ts";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb } from "./helpers.ts";

const record = (over: Partial<{ chainId: number; escrow: string; hash: string }> = {}) =>
  ({
    chainId: over.chainId ?? 31337,
    deployBlockHash: over.hash ?? `0x${"aa".repeat(32)}`,
    contracts: { JobEscrow: { address: over.escrow ?? "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0" } },
  }) as unknown as DeploymentRecord;

describe("db/binding: database <-> deployment", () => {
  let db: Db;
  beforeEach(async () => {
    if (db) await db.$disconnect();
    db = await emptyTestDb();
  });
  after(async () => db?.$disconnect());

  it("binds a new empty database once, then matches on every restart", async () => {
    const first = await ensureDeploymentBinding(db, record(), "localhost");
    assert.equal(first.status, "bound");
    const again = await ensureDeploymentBinding(db, record(), "localhost");
    assert.equal(again.status, "matched");
    // address case does not matter
    assert.equal((await ensureDeploymentBinding(db, record({ escrow: "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0" }), "localhost")).status, "matched");
  });

  it("refuses another deployment (escrow / block hash / chain id) and never overwrites the binding", async () => {
    await ensureDeploymentBinding(db, record(), "localhost");
    const stored = await db.deploymentBinding.findUnique({ where: { id: 1 } });
    for (const other of [
      record({ escrow: "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9" }),
      record({ hash: `0x${"bb".repeat(32)}` }),
      record({ chainId: 11155111 }),
    ]) {
      await assert.rejects(
        ensureDeploymentBinding(db, other, "localhost"),
        (e: unknown) => e instanceof DeploymentBindingError && /dev:reset/.test(e.message),
      );
    }
    assert.deepEqual(await db.deploymentBinding.findUnique({ where: { id: 1 } }), stored);
  });

  it("sepolia: the mismatch message promises no automatic reset or redeploy", async () => {
    await ensureDeploymentBinding(db, record({ chainId: 11155111 }), "sepolia");
    await assert.rejects(
      ensureDeploymentBinding(db, record({ chainId: 11155111, hash: `0x${"cc".repeat(32)}` }), "sepolia"),
      (e: unknown) => e instanceof DeploymentBindingError && /Nothing is reset or redeployed automatically/.test(e.message),
    );
  });

  it("does not bind a database that already holds data but has no binding", async () => {
    await db.user.create({ data: { email: "someone@example.test", passwordHash: "x", role: "WORKER" } });
    await assert.rejects(ensureDeploymentBinding(db, record(), "localhost"), /has data but no deployment binding/);
    assert.equal(await db.deploymentBinding.count(), 0);
  });
});
