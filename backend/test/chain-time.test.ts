import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChainTimeUnavailableError, getLatestBlockTime, signatureDeadline } from "../src/chain/time.ts";
import { requireLocalNode } from "./helpers.ts";

const serverNow = () => Math.floor(Date.now() / 1000);

describe("chain/time: blockchain time, never server time", () => {
  it("uses the latest block time even when it is far ahead of the server clock", async () => {
    const ahead = serverNow() + 72 * 3600 + 123; // e.g. after the 72h local time travel
    const provider = { getBlock: async () => ({ timestamp: ahead, number: 42 }) };
    assert.deepEqual(await getLatestBlockTime(provider), { timestamp: BigInt(ahead), blockNumber: 42 });
    assert.equal(await signatureDeadline(provider, 600), BigInt(ahead) + 600n);
  });

  it("also when the chain is behind the server clock", async () => {
    const behind = serverNow() - 86_400;
    const provider = { getBlock: async () => ({ timestamp: behind, number: 1 }) };
    assert.equal(await signatureDeadline(provider, 600), BigInt(behind) + 600n);
  });

  it("fails instead of falling back to server time when the chain time is unavailable", async () => {
    const down = { getBlock: async (): Promise<never> => Promise.reject(new Error("ECONNREFUSED")) };
    await assert.rejects(getLatestBlockTime(down), ChainTimeUnavailableError);
    await assert.rejects(signatureDeadline(down, 600), ChainTimeUnavailableError);
    await assert.rejects(getLatestBlockTime({ getBlock: async () => null }), ChainTimeUnavailableError);
  });

  it("local node: reads the latest block timestamp", async () => {
    const provider = await requireLocalNode();
    try {
      const latest = await provider.getBlock("latest");
      const t = await getLatestBlockTime(provider);
      assert.equal(t.timestamp, BigInt(latest!.timestamp));
      const drift = Number(t.timestamp) - serverNow();
      console.log(`    local chain time - server time = ${drift}s`);
    } finally {
      provider.destroy();
    }
  });
});
