/**
 * Public RPC limits (PublicNode: eth_getLogs range cap, recent state only): node errors are told apart from
 * contract answers, and CareerSBT event lookups are split into consecutive LOG_CHUNK_BLOCKS ranges.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface, makeError } from "ethers";
import { ethersCareerChain } from "../src/chain/career.ts";
import { ethersHistoryChain, isHistoricalStateUnavailable } from "../src/chain/history.ts";

const ADDR = "0x00000000000000000000000000000000000000aa";
const TRUST = new Interface(["function isTrustedForwarder(address) view returns (bool)"]);

describe("historical state unavailable vs other errors", () => {
  it("recognises a refusal of old state (PublicNode, geth) and nothing else", () => {
    assert.equal(isHistoricalStateUnavailable({ info: { error: { message: "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode" } } }), true);
    assert.equal(isHistoricalStateUnavailable(new Error("missing trie node 1234 (path )")), true);
    for (const other of [new Error("connection reset"), new Error("execution reverted"), { info: { error: { message: "exceed maximum block range: 50000" } } }, null, "x"]) {
      assert.equal(isHistoricalStateUnavailable(other), false);
    }
  });

  it("isTrustedForwarder: the contract's answer (true / revert / no valid return) vs node errors thrown", async () => {
    const chainWith = (call: () => Promise<string>) =>
      ethersHistoryChain({ provider: { call } as never, chainId: 1, deployBlock: 0, escrow: { address: ADDR, abi: [] }, token: { address: ADDR, abi: [] }, forwarder: ADDR, logChunkBlocks: 0 });
    assert.equal(await chainWith(async () => TRUST.encodeFunctionResult("isTrustedForwarder", [true])).isTrustedForwarder(ADDR, 1), true);
    assert.equal(await chainWith(async () => TRUST.encodeFunctionResult("isTrustedForwarder", [false])).isTrustedForwarder(ADDR, 1), false);
    assert.equal(await chainWith(async () => "0x").isTrustedForwarder(ADDR, 1), false); // not a contract
    assert.equal(await chainWith(async () => { throw makeError("execution reverted", "CALL_EXCEPTION"); }).isTrustedForwarder(ADDR, 1), false);
    await assert.rejects(chainWith(async () => { throw Object.assign(new Error("could not coalesce error"), { info: { error: { message: "Archive requests require a personal token" } } }); }).isTrustedForwarder(ADDR, 1), /coalesce/);
    await assert.rejects(chainWith(async () => { throw new Error("connection reset"); }).isTrustedForwarder(ADDR, 1), /connection reset/);
  });
});

describe("CareerSBT event lookups in LOG_CHUNK_BLOCKS ranges", () => {
  /** a provider that records each eth_getLogs range and refuses ranges wider than a public RPC allows */
  function fakeProvider(tip: number, maxRange: number) {
    const ranges: [number, number][] = [];
    const p = {
      get provider() {
        return p;
      },
      async send(method: string) {
        assert.equal(method, "eth_blockNumber");
        return `0x${tip.toString(16)}`;
      },
      async getLogs(f: { fromBlock: number; toBlock: number }) {
        const [a, b] = [Number(f.fromBlock), Number(f.toBlock)];
        if (b - a + 1 > maxRange) throw new Error(`exceed maximum block range: ${maxRange}`);
        ranges.push([a, b]);
        return [];
      },
    };
    return { p, ranges };
  }
  const sbtAbi = [
    "event CredentialIssued(uint256 indexed tokenId, address indexed owner, uint32 version, bytes32 jsonHash)",
    "event CredentialUpdated(uint256 indexed tokenId, uint32 version, bytes32 jsonHash)",
    "event CredentialRevoked(uint256 indexed tokenId, uint32 version, address indexed actor)",
  ];

  it("covers [deployBlock, latest] with consecutive, non-overlapping ranges within the cap (no gap, no duplicate)", async () => {
    for (const [deployBlock, tip, size] of [[100, 100, 2000], [100, 5099, 2000], [100, 5100, 2000], [7, 120_006, 50_000], [0, 9, 1]] as const) {
      const { p, ranges } = fakeProvider(tip, 50_000);
      const chain = ethersCareerChain({ provider: p as never, address: ADDR, abi: sbtAbi, chainId: 1, policyHash: "0x", deployBlock, logChunkBlocks: size });
      await chain.revocations(1n);
      assert.equal(ranges[0][0], deployBlock);
      assert.equal(ranges.at(-1)![1], tip);
      for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1, `gap or overlap at ${i}`);
      assert.ok(ranges.every(([a, b]) => b >= a && b - a + 1 <= size));
    }
  });

  it("0 / unset = one request (localhost behaviour); a range over the node's cap fails loudly", async () => {
    const one = fakeProvider(500, 1_000_000);
    await ethersCareerChain({ provider: one.p as never, address: ADDR, abi: sbtAbi, chainId: 1, policyHash: "0x", deployBlock: 10 }).revocations(1n);
    assert.deepEqual(one.ranges, [[10, 500]]);
    const capped = fakeProvider(200_000, 50_000);
    await assert.rejects(ethersCareerChain({ provider: capped.p as never, address: ADDR, abi: sbtAbi, chainId: 1, policyHash: "0x", deployBlock: 0, logChunkBlocks: 0 }).registrations(ADDR), /exceed maximum block range/);
  });
});
