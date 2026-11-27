/**
 * Allow-list of gas-sponsored calls (src/modules/relay/policy.ts) against the real compiled ABIs: every listed
 * function exists, no admin / owner function and no token transfer is listed, decoding refuses unknown
 * targets, unlisted functions and trailing bytes, and relay limits come from the environment.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { Interface, Wallet } from "ethers";
import { BACKEND_ROOT, DEFAULT_RELAY } from "../src/config/env.ts";
import { decodeAllowed, decodeRevert, RELAY_RULES, type RelayContracts } from "../src/modules/relay/policy.ts";
import { localEnv } from "./helpers.ts";

const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts", "contracts");
const abi = async (name: string) => (JSON.parse(await fs.readFile(path.join(ARTIFACTS, `${name}.sol`, `${name}.json`), "utf8")) as { abi: unknown[] }).abi;

async function contracts(): Promise<RelayContracts> {
  return {
    JobEscrow: { address: Wallet.createRandom().address, abi: await abi("JobEscrow") },
    MockToken: { address: Wallet.createRandom().address, abi: await abi("MockToken") },
    CareerSBT: { address: Wallet.createRandom().address, abi: await abi("CareerSBT") },
  };
}

describe("relay allow-list", () => {
  it("every rule names an existing state-changing function; admin, owner and transfer functions are never listed", async () => {
    const c = await contracts();
    for (const r of RELAY_RULES) {
      const f = new Interface(c[r.target].abi as never).getFunction(r.fn);
      assert.ok(f !== null && !f.constant, `${r.target}.${r.fn}`);
      assert.ok(r.gasCap > 0n && r.gasCap <= 300_000n);
    }
    const listed = new Set(RELAY_RULES.map((r) => `${r.target}.${r.fn}`));
    for (const forbidden of [
      "JobEscrow.grantEmployer",
      "JobEscrow.revokeEmployer",
      "JobEscrow.transferAdmin",
      "JobEscrow.acceptAdmin",
      "CareerSBT.issue",
      "CareerSBT.update",
      "CareerSBT.revoke",
      "CareerSBT.transferOwnership",
      "CareerSBT.acceptOwnership",
      "CareerSBT.renounceOwnership",
      "MockToken.transfer",
      "MockToken.transferFrom",
    ]) {
      assert.ok(!listed.has(forbidden), forbidden);
    }
    // every user-facing JobEscrow function is sponsored (the screens offer no direct path)
    const escrowWrites = new Interface(c.JobEscrow.abi as never).fragments.filter((f) => f.type === "function" && !(f as unknown as { constant: boolean }).constant).map((f) => (f as unknown as { name: string }).name);
    for (const fn of escrowWrites.filter((n) => !["grantEmployer", "revokeEmployer", "transferAdmin", "acceptAdmin"].includes(n))) assert.ok(listed.has(`JobEscrow.${fn}`), fn);
  });

  it("decoding: listed calls only, exact ABI encoding, known targets; custom errors decoded", async () => {
    const c = await contracts();
    const esc = new Interface(c.JobEscrow.abi as never);
    const tok = new Interface(c.MockToken.abi as never);
    const sbt = new Interface(c.CareerSBT.abi as never);
    const accept = esc.encodeFunctionData("acceptHire", [1n, 1, "0x" + "ab".repeat(32)]);
    const d = decodeAllowed(c, c.JobEscrow.address, accept)!;
    assert.deepEqual([d.target, d.fn, d.rule.role, d.rule.kind], ["JobEscrow", "acceptHire", "WORKER", "general"]);
    assert.equal(decodeAllowed(c, c.JobEscrow.address, esc.encodeFunctionData("approveCompletion", [1n]))!.rule.kind, "payout");
    assert.equal(decodeAllowed(c, c.MockToken.address, tok.encodeFunctionData("faucet", []))!.rule.kind, "faucet");
    assert.equal(decodeAllowed(c, c.CareerSBT.address, sbt.encodeFunctionData("revokeByHolder", [1n, 1]))!.fn, "revokeByHolder");
    // refused
    assert.equal(decodeAllowed(c, c.JobEscrow.address, esc.encodeFunctionData("grantEmployer", [Wallet.createRandom().address])), null);
    assert.equal(decodeAllowed(c, c.CareerSBT.address, sbt.encodeFunctionData("revoke", [1n, 1])), null);
    assert.equal(decodeAllowed(c, c.MockToken.address, tok.encodeFunctionData("transfer", [Wallet.createRandom().address, 1n])), null);
    assert.equal(decodeAllowed(c, Wallet.createRandom().address, accept), null); // unknown target
    assert.equal(decodeAllowed(c, c.MockToken.address, accept), null); // function of another contract
    assert.equal(decodeAllowed(c, c.JobEscrow.address, accept + "00".repeat(20)), null); // trailing bytes (spoofed sender)
    assert.equal(decodeAllowed(c, c.JobEscrow.address, "0x12345678"), null);
    assert.equal(decodeRevert(c, c.JobEscrow.address, esc.encodeErrorResult("OfferNonceMismatch", [1n, 2, 1])), "OfferNonceMismatch");
    assert.equal(decodeRevert(c, c.CareerSBT.address, sbt.encodeErrorResult("NotCredentialHolder", [1n, Wallet.createRandom().address])), "NotCredentialHolder");
  });

  it("limits from the environment, with the decided defaults (worker 30, employer 50, faucet 1 per 24 h)", () => {
    const d = localEnv().relay;
    assert.deepEqual([d.workerDailyLimit, d.employerDailyLimit, d.faucetDailyLimit], [30, 50, 1]);
    assert.equal(d.dailyBudgetWei, DEFAULT_RELAY.dailyBudgetWei);
    const custom = localEnv({ RELAY_WORKER_DAILY_LIMIT: "5", RELAY_MAX_FEE_GWEI: "1.5", RELAY_DAILY_BUDGET_ETH: "0.01" }).relay;
    assert.deepEqual([custom.workerDailyLimit, custom.maxFeePerGasWei, custom.dailyBudgetWei], [5, 1_500_000_000n, 10_000_000_000_000_000n]);
    assert.throws(() => localEnv({ RELAY_DAILY_BUDGET_ETH: "-1" }));
  });
});
