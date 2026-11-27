/**
 * Gas-sponsoring helpers shared by the screens (frontend/src/lib/relay-state.ts, browser-independent) and the
 * backend's deadline reference (DECISIONS.md §16 F): deadline = max(latest block time, now) + validity;
 * waiting for the receipt's block is bounded, retries read errors and never throws; per-account limit cache
 * drops results of a previous account / session.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AccountScopedCache, signatureDeadline, waitForBlock } from "../../frontend/src/lib/relay-state.ts";
import { signatureReferenceTime } from "../src/modules/relay/routes.ts";

describe("relay signature deadline (screens) and reference time (backend)", () => {
  it("uses the later of the latest block time and the current time", () => {
    // the local node has not mined for 10 minutes: the block time is old, the wall clock decides
    assert.equal(signatureDeadline(1_000, 1_600_000, 600), 2_200n);
    // the chain is ahead of the clock (e.g. time travel on a test node): the block time decides
    assert.equal(signatureDeadline(5_000, 1_600_000, 600), 5_600n);
    assert.equal(signatureReferenceTime(1_000n, 1_600_999), 1_600n);
    assert.equal(signatureReferenceTime(5_000n, 1_600_000), 5_000n);
  });
});

describe("waiting for the receipt's block after a sponsored transaction", () => {
  const fakeClock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };
  it("resolves true once the provider reaches the block, retrying read errors", async () => {
    const c = fakeClock();
    const seen = [5, NaN, 6, 7];
    let i = 0;
    const get = async () => {
      const v = seen[Math.min(i++, seen.length - 1)];
      if (Number.isNaN(v)) throw new Error("provider hiccup");
      return v;
    };
    assert.equal(await waitForBlock(get, 7, { ...c, intervalMs: 1000, timeoutMs: 10_000 }), true);
    assert.equal(i, 4);
  });
  it("gives up after the time limit without throwing (the transaction stays successful, nothing re-sent)", async () => {
    const c = fakeClock();
    let calls = 0;
    const r = await waitForBlock(async () => (calls++, 3), 9, { ...c, intervalMs: 1000, timeoutMs: 5000 });
    assert.equal(r, false);
    assert.equal(calls, 6); // t = 0..5 s
    assert.equal(await waitForBlock(async () => Promise.reject(new Error("down")), 1, { ...c, timeoutMs: 2000 }), false);
  });
});

describe("per-account relay limits cache", () => {
  it("a load of the previous account (or from before a reset) never becomes the current value", async () => {
    const cache = new AccountScopedCache<string>();
    let release!: (v: string) => void;
    const slow = cache.load("1:0xA", () => new Promise<string>((r) => (release = r)));
    // switch to another account before the first answer arrives
    const other = await cache.load("2:0xB", async () => "limits of B");
    assert.equal(other, "limits of B");
    release("limits of A");
    assert.equal(await slow, null); // dropped
    assert.equal(await cache.load("2:0xB", async () => "reloaded"), "limits of B"); // cached for B
    // logout / wallet switch
    cache.reset();
    assert.equal(cache.isCurrent("2:0xB"), false);
    assert.equal(await cache.load("2:0xB", async () => "fresh after reset"), "fresh after reset");
    // a reset while loading drops the pending result too
    let late!: (v: string) => void;
    const pending = cache.load("2:0xB", () => new Promise<string>((r) => (late = r)), true);
    cache.reset("2:0xB");
    late("stale");
    assert.equal(await pending, null);
  });
  it("refresh reloads; subscribers are told after a sponsored request; a failed load is not cached", async () => {
    const cache = new AccountScopedCache<number>();
    let n = 0;
    assert.equal(await cache.load("k", async () => ++n), 1);
    assert.equal(await cache.load("k", async () => ++n), 1);
    assert.equal(await cache.load("k", async () => ++n, true), 2);
    let told = 0;
    const off = cache.subscribe(() => told++);
    cache.notify();
    off();
    cache.notify();
    assert.equal(told, 1);
    await assert.rejects(cache.load("k", async () => Promise.reject(new Error("x")), true));
    assert.equal(await cache.load("k", async () => 42), 42);
  });
});
