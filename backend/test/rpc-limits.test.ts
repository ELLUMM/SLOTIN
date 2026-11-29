/**
 * Public RPC limits (PublicNode: eth_getLogs range cap, recent state only): node errors are told apart from
 * contract answers, and CareerSBT event lookups are split into consecutive LOG_CHUNK_BLOCKS ranges.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface, makeError } from "ethers";
import { ethersCareerChain } from "../src/chain/career.ts";
import { ethersHistoryChain, isHistoricalStateUnavailable } from "../src/chain/history.ts";
import * as jobsModule from "../src/chain/jobs.ts";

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

describe("employer JobCreated lookups for deposit recovery (ranges, incremental, failures)", () => {
  const escrowAbi = ["event JobCreated(uint256 indexed jobId, address indexed employer, uint16 indexed workCategoryCode, uint256 wage, uint64 workStart, uint64 workEnd, bytes32 termsHash)"];
  const iface = new Interface(escrowAbi);
  const ESCROW = "0x00000000000000000000000000000000000000bb";
  const EMPLOYER = "0x00000000000000000000000000000000000000cc";
  function setup(maxRange: number) {
    const ranges: [number, number][] = [];
    const logs: { blockNumber: number; jobId: bigint }[] = [];
    let fail = false;
    const provider = {
      async getLogs(f: { fromBlock: number; toBlock: number }) {
        const [a, b] = [Number(f.fromBlock), Number(f.toBlock)];
        if (fail) throw new Error("connection reset");
        if (b - a + 1 > maxRange) throw new Error(`exceed maximum block range: ${maxRange}`);
        ranges.push([a, b]);
        return logs
          .filter((l) => l.blockNumber >= a && l.blockNumber <= b)
          .map((l, i) => {
            const e = iface.encodeEventLog("JobCreated", [l.jobId, EMPLOYER, 3, 5n, 10n, 20n, "0x" + "11".repeat(32)]);
            return { address: ESCROW, topics: e.topics, data: e.data, index: i, blockNumber: l.blockNumber, transactionHash: "0x" + "ab".repeat(32) };
          });
      },
    };
    const { ethersJobChain, RESCAN_BLOCKS } = jobsModule;
    const chain = ethersJobChain({ provider: provider as never, escrow: ESCROW, abi: escrowAbi, chainId: 1, token: ADDR, deployBlock: 100, logChunkBlocks: maxRange });
    return { chain, ranges, logs, setFail: (v: boolean) => (fail = v), RESCAN_BLOCKS };
  }

  it("covers [deployBlock, head] in consecutive ranges, then reads only the recent blocks again; a failed read throws and changes nothing", async () => {
    const t = setup(2000);
    t.logs.push({ blockNumber: 150, jobId: 1n }, { blockNumber: 4_500, jobId: 2n });
    const first = await t.chain.jobsCreatedBy(EMPLOYER, 5_099);
    assert.deepEqual(first.map((e) => e.jobId), [1n, 2n]);
    assert.deepEqual(t.ranges, [[100, 2099], [2100, 4099], [4100, 5099]]);
    // later: only the last RESCAN_BLOCKS blocks before the cached head are read again (reorgs, lagging log node)
    t.ranges.length = 0;
    t.logs.push({ blockNumber: 6_000, jobId: 3n });
    const second = await t.chain.jobsCreatedBy(EMPLOYER, 6_100);
    assert.deepEqual(second.map((e) => e.jobId), [1n, 2n, 3n]);
    assert.equal(t.ranges[0][0], 5_099 - t.RESCAN_BLOCKS + 1);
    assert.equal(t.ranges.at(-1)![1], 6_100);
    // no gap, no duplicate between consecutive ranges
    for (let i = 1; i < t.ranges.length; i++) assert.equal(t.ranges[i][0], t.ranges[i - 1][1] + 1);
    // a failing node: thrown (never "no jobs"), and the next read still finds everything
    t.setFail(true);
    await assert.rejects(t.chain.jobsCreatedBy(EMPLOYER, 6_200), /connection reset/);
    t.setFail(false);
    assert.deepEqual((await t.chain.jobsCreatedBy(EMPLOYER, 6_200)).map((e) => e.jobId), [1n, 2n, 3n]);
  });

  it("a log node far behind the head: the remembered ranges may miss a job, a fresh read (used for deposit decisions) never does", async () => {
    const t = setup(2000);
    t.logs.push({ blockNumber: 3_000, jobId: 7n });
    // the first read is answered by a node that has indexed nothing after block 1000 (it returns no logs above it)
    const all = t.logs.splice(0);
    assert.deepEqual(await t.chain.jobsCreatedBy(EMPLOYER, 9_000), []);
    t.logs.push(...all); // the node catches up
    // remembered: only the last RESCAN_BLOCKS before 9000 are read again -> block 3000 is not seen
    assert.deepEqual((await t.chain.jobsCreatedBy(EMPLOYER, 9_100)).map((e) => e.jobId), []);
    // fresh: every range from the deployment block again
    t.ranges.length = 0;
    assert.deepEqual((await t.chain.jobsCreatedBy(EMPLOYER, 9_100, { fresh: true })).map((e) => e.jobId), [7n]);
    assert.equal(t.ranges[0][0], 100);
    // the fresh result also repairs the remembered ranges
    assert.deepEqual((await t.chain.jobsCreatedBy(EMPLOYER, 9_200)).map((e) => e.jobId), [7n]);
  });
});
