/**
 * Trade history, internal career, bidirectional statistics and certificates on the isolated test node
 * (npm run test:chain, port 8547; IMPLEMENTATION_PLAN B1–B5). Fresh contracts, real trades:
 *   J1  NORMAL, every action relayed through Forwarder.execute (offer withdrawn, re-offered, accepted)
 *   J2  TIMEOUT (another employer), direct transactions
 *   J3  DISPUTE_PAID before workEnd; dispute + proposal inside an external executeBatch submitted by a third
 *       party together with an expired request, a forged one, a request to MockToken and a failing call
 *   J4  DISPUTE_REFUNDED after a rejected and a withdrawn proposal      J5  mutual cancellation (one rejected)
 *   J6  offer rejected, pre-hire cancel    J7  expired without hiring    J8  unresolved dispute    J9  in progress
 *   J10 not linked to a SlotIn posting (NORMAL)    J11 SlotIn posting whose DB terms were tampered (NORMAL)
 * Time travel only on this node. Checks: career and statistics, timelines with requester vs. submitter, linked
 * records, integrity, certificate data and PDF, access control, block pinning, chunked log reads.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, keccak256, parseEther, type Signer, Wallet } from "ethers";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import { buildTermsDocument, canonicalTermsJson, generateSalt } from "../../../shared/terms/terms.ts";
import { ethersHistoryChain, type HistoryChain } from "../../src/chain/history.ts";
import { ethersJobChain } from "../../src/chain/jobs.ts";
import { FORWARD_REQUEST_TYPES } from "../../src/chain/relay.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { certificateData, DISCLAIMER } from "../../src/modules/history/certificate.ts";
import { buildTimeline, loadJob } from "../../src/modules/history/service.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { makeUser, type TestUser } from "../review-helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547") throw new Error("run with `npm run test:chain` (isolated node on port 8547)");
const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never[]; bytecode: string };
const WAGE = parseEther("10");
const PAY_WORKER = 1;
const REFUND_EMPLOYER = 2;

describe("trade history, career and certificates (isolated test node)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let api: TestApi;
  let history: HistoryChain;
  let fwd: Contract;
  let escrowAddr: string;
  let tokenAddr: string;
  let escAbi: never[];
  let tokAbi: never[];
  let relayer: Signer;
  let outsider: Signer;
  const keys = {} as Record<"e1" | "e2" | "w1" | "w2", Wallet>;
  const users = {} as Record<"e1" | "e2" | "w1" | "w2", TestUser>;
  const workplace = {} as Record<"e1" | "e2", number>;
  const J: Record<string, string> = {};
  let T0 = 0n;
  let beforeJ1Final = 0;

  const escrowAs = (k: Wallet) => new Contract(escrowAddr, escAbi, k);
  const tokenAs = (k: Wallet) => new Contract(tokenAddr, tokAbi, k);
  const now = async () => BigInt((await provider.getBlock("latest"))!.timestamp);
  const travelTo = async (t: bigint) => {
    const n = await now();
    if (t > n) await provider.send("evm_increaseTime", [Number(t - n)]);
    await provider.send("evm_mine", []);
  };
  const send = async (p: Promise<{ wait(): Promise<unknown> }>) => (await p).wait();
  const direct = (k: Wallet, fn: string, args: unknown[]) => send(escrowAs(k).getFunction(fn)(...args));

  /** A ForwardRequestData signed by `key` for the current forwarder nonce (+ offset within one batch). */
  async function request(key: Wallet, target: string, iface: Contract["interface"], fn: string, args: unknown[], over: { nonceOffset?: bigint; deadline?: bigint; signWith?: Wallet } = {}) {
    const data = iface.encodeFunctionData(fn, args);
    const nonce = ((await fwd.getFunction("nonces")(key.address)) as bigint) + (over.nonceOffset ?? 0n);
    const msg = { from: key.address, to: target, value: 0n, gas: 300_000n, nonce, deadline: over.deadline ?? (await now()) + 3600n, data };
    const d = { name: "SlotInForwarder", version: "1", chainId: 31337, verifyingContract: await fwd.getAddress() };
    const signature = await (over.signWith ?? key).signTypedData(d, FORWARD_REQUEST_TYPES, msg);
    return { from: msg.from, to: msg.to, value: 0n, gas: msg.gas, deadline: msg.deadline, data, signature };
  }
  const escIface = () => new Contract(escrowAddr, escAbi).interface;
  /** Relayed through Forwarder.execute by the relayer (account #19). */
  const relayed = async (key: Wallet, fn: string, args: unknown[]) => send((fwd.connect(relayer) as Contract).getFunction("execute")(await request(key, escrowAddr, escIface(), fn, args)));

  /** createJob (direct or relayed) + a SlotIn posting row linked to it (unless slotin = false). */
  async function newJob(name: string, who: "e1" | "e2", cat: number, start: bigint, end: bigint, opts: { relayed?: boolean; slotin?: boolean } = {}) {
    const k = keys[who];
    const doc = buildTermsDocument({
      chainId: 31337,
      escrow: escrowAddr,
      employer: k.address,
      wage: WAGE.toString(),
      workStart: start.toString(),
      workEnd: end.toString(),
      workCategoryCode: cat,
      workplaceName: `${who} 가상 사업장`,
      workLocation: "서울시 가상구 1",
      title: `${name} 공고`,
      breakMinutes: 30,
      qualification: { externalMonthsMin: 0, slotinCountMin: 0, combine: "AND" },
      duties: "진열·계산",
      salt: generateSalt(),
    });
    const json = canonicalTermsJson(doc);
    const hash = keccak256(new TextEncoder().encode(json));
    const args = [WAGE, start, end, cat, hash];
    const receipt = (opts.relayed ? await relayed(k, "createJob", args) : await direct(k, "createJob", args)) as { logs: { topics: string[]; address: string }[]; hash: string };
    const log = receipt.logs.find((l) => l.address.toLowerCase() === escrowAddr.toLowerCase() && l.topics[0] === escIface().getEvent("JobCreated")!.topicHash)!;
    const jobId = BigInt(log.topics[1]!).toString();
    J[name] = jobId;
    if (opts.slotin !== false) {
      await db.jobPosting.create({
        data: { workplaceId: workplace[who], wage: doc.wage, workStart: start, workEnd: end, termsJson: json, termsSalt: doc.salt, termsSchemaVersion: doc.schemaVersion, title: doc.title, workplaceName: doc.workplaceName, workLocation: doc.workLocation, breakMinutes: 30, duties: doc.duties!, externalMonthsMin: 0, slotinCountMin: 0, qualificationCombine: "AND", chainJobId: jobId, createTxHash: receipt.hash.toLowerCase(), activatedAt: new Date() },
      });
    }
    return { jobId, hash };
  }
  const hire = async (name: string, hash: string, worker: "w1" | "w2" = "w1") => {
    await direct(keys.e1, "hireWorker", [J[name], keys[worker].address]);
    const nonce = Number((await new Contract(escrowAddr, escAbi, provider).getFunction("getJob")(J[name])).offerNonce);
    await direct(keys[worker], "acceptHire", [J[name], nonce, hash]);
  };

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1 }); // no response cache: wallet nonces are read right after each transaction
    const admin = await provider.getSigner(0);
    relayer = await provider.getSigner(19);
    outsider = await provider.getSigner(18);
    const fa = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
    const ma = await artifact("contracts/MockToken.sol/MockToken.json");
    const ea = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
    const f = await (await new ContractFactory(fa.abi, fa.bytecode, admin).deploy("SlotInForwarder")).waitForDeployment();
    const deployBlock = (await provider.getBlockNumber()) - 0;
    const t = await (await new ContractFactory(ma.abi, ma.bytecode, admin).deploy(await f.getAddress())).waitForDeployment();
    const e = await (await new ContractFactory(ea.abi, ea.bytecode, admin).deploy(await t.getAddress(), await f.getAddress())).waitForDeployment();
    fwd = new Contract(await f.getAddress(), fa.abi, provider);
    escrowAddr = await e.getAddress();
    tokenAddr = await t.getAddress();
    escAbi = ea.abi;
    tokAbi = ma.abi;
    for (const k of ["e1", "e2", "w1", "w2"] as const) {
      keys[k] = new Wallet(Wallet.createRandom().privateKey, provider);
      await send(admin.sendTransaction({ to: keys[k].address, value: parseEther("10") }));
    }
    for (const k of ["e1", "e2"] as const) {
      await send(new Contract(escrowAddr, ea.abi, admin).getFunction("grantEmployer")(keys[k].address));
      await send(tokenAs(keys[k]).getFunction("faucet")());
      await send(tokenAs(keys[k]).getFunction("approve")(escrowAddr, parseEther("1000")));
    }
    history = ethersHistoryChain({ provider, chainId: 31337, deployBlock, escrow: { address: escrowAddr, abi: ea.abi }, token: { address: tokenAddr, abi: ma.abi }, forwarder: await f.getAddress(), logChunkBlocks: 0 });
    db = await emptyTestDb();
    for (const k of ["e1", "e2"] as const) {
      users[k] = await makeUser(db, `${k}@example.test`, "EMPLOYER", { wallet: keys[k].address });
      const w = await db.workplace.create({ data: { ownerId: users[k].id, businessNumber: k === "e1" ? "1111111119" : "2222222227" } });
      workplace[k] = w.id;
    }
    for (const k of ["w1", "w2"] as const) users[k] = await makeUser(db, `${k}@example.test`, "WORKER", { wallet: keys[k].address });
    const record = {
      chainId: 31337,
      deployBlock,
      forwarderDomain: { name: "SlotInForwarder", version: "1" },
      contracts: { Forwarder: { address: await f.getAddress(), abi: fa.abi }, MockToken: { address: tokenAddr, abi: ma.abi }, JobEscrow: { address: escrowAddr, abi: ea.abi } },
    } as unknown as DeploymentRecord;
    api = await startTestApi(db, { record, history, jobs: ethersJobChain({ provider, escrow: escrowAddr, abi: ea.abi, chainId: 31337, token: tokenAddr }) });

    // ---------------------------------------------------------------- phase A: before work start
    T0 = await now();
    const start = T0 + 3600n;
    const end = T0 + 7200n;
    const far = T0 + 30n * 86400n;
    // J1: everything relayed through execute; offer 1 withdrawn, offer 2 accepted
    const j1 = await newJob("J1", "e1", 3, start, end, { relayed: true });
    await relayed(keys.e1, "hireWorker", [J.J1, keys.w1.address]);
    await relayed(keys.e1, "withdrawOffer", [J.J1, 1]);
    await relayed(keys.e1, "hireWorker", [J.J1, keys.w1.address]);
    await relayed(keys.w1, "acceptHire", [J.J1, 2, j1.hash]);
    await db.application.create({ data: { postingId: (await db.jobPosting.findUniqueOrThrow({ where: { chainJobId: J.J1 } })).id, workerId: users.w1.id } });
    // J2: another employer, direct; J3 / J9 end far in the future
    const j2 = await newJob("J2", "e2", 1, start, end);
    await direct(keys.e2, "hireWorker", [J.J2, keys.w1.address]);
    await direct(keys.w1, "acceptHire", [J.J2, 1, j2.hash]);
    const j3 = await newJob("J3", "e1", 3, start, far);
    await hire("J3", j3.hash);
    const j4 = await newJob("J4", "e1", 3, start, end);
    await hire("J4", j4.hash);
    // J5: mutual cancellation, the first request rejected
    const j5 = await newJob("J5", "e1", 3, start, end);
    await hire("J5", j5.hash);
    await direct(keys.w1, "requestCancellation", [J.J5]);
    await direct(keys.e1, "rejectCancellation", [J.J5, 1]);
    await direct(keys.e1, "requestCancellation", [J.J5]);
    await direct(keys.w1, "agreeCancellation", [J.J5, 2]);
    // J6: offer rejected, cancelled before hiring; J7: never hired (expired later)
    await newJob("J6", "e1", 3, start, end);
    await direct(keys.e1, "hireWorker", [J.J6, keys.w2.address]);
    await direct(keys.w2, "rejectOffer", [J.J6, 1]);
    await direct(keys.e1, "cancelJob", [J.J6]);
    await newJob("J7", "e1", 3, start, end);
    const j8 = await newJob("J8", "e1", 3, start, end);
    await hire("J8", j8.hash);
    const j9 = await newJob("J9", "e1", 3, start, far);
    await hire("J9", j9.hash);
    const j10 = await newJob("J10", "e1", 2, start, end, { slotin: false });
    await hire("J10", j10.hash);
    const j11 = await newJob("J11", "e1", 2, start, end);
    await hire("J11", j11.hash);
    // the database row of J11 is tampered: another category in the stored terms (hash no longer matches)
    const p11 = await db.jobPosting.findUniqueOrThrow({ where: { chainJobId: J.J11 } });
    await db.jobPosting.update({ where: { id: p11.id }, data: { termsJson: p11.termsJson.replace('"workCategoryCode":"2"', '"workCategoryCode":"1"') } });

    // ---------------------------------------------------------------- phase B: after work start
    await travelTo(start + 60n);
    await direct(keys.e1, "expireJob", [J.J7]);
    // J3: an external executeBatch (submitted by account #18, non-atomic): expired (skipped), dispute, proposal
    // (same signer, next nonce), forged (skipped), a MockToken request, and a call that fails (success = false)
    const tokIface = new Contract(tokenAddr, tokAbi).interface;
    const batch = [
      await request(keys.e1, escrowAddr, escIface(), "raiseDispute", [J.J3], { deadline: (await now()) - 30n }),
      await request(keys.e1, escrowAddr, escIface(), "raiseDispute", [J.J3]),
      await request(keys.e1, escrowAddr, escIface(), "proposeSettlement", [J.J3, PAY_WORKER], { nonceOffset: 1n }),
      await request(keys.w1, escrowAddr, escIface(), "requestCancellation", [J.J9], { signWith: keys.w2 }),
      await request(keys.w2, tokenAddr, tokIface, "approve", [escrowAddr, 1n]),
      await request(keys.w2, escrowAddr, escIface(), "agreeSettlement", [J.J3, 1, PAY_WORKER], { nonceOffset: 1n }),
    ];
    const batchReceipt = (await send((fwd.connect(outsider) as Contract).getFunction("executeBatch")(batch, await outsider.getAddress(), { gasLimit: 3_000_000n }))) as { logs: { address: string; topics: string[]; data: string }[] };
    const executed = batchReceipt.logs.filter((l) => l.address.toLowerCase() === (fwd.target as string).toLowerCase()).map((l) => fwd.interface.parseLog(l)!.args);
    assert.deepEqual(executed.map((a) => [a.signer, a.success]), [[keys.e1.address, true], [keys.e1.address, true], [keys.w2.address, true], [keys.w2.address, false]]);
    await relayed(keys.w1, "agreeSettlement", [J.J3, 1, PAY_WORKER]); // paid before workEnd
    // J4: rejected, withdrawn, agreed refund
    await direct(keys.e1, "raiseDispute", [J.J4]);
    await direct(keys.e1, "proposeSettlement", [J.J4, REFUND_EMPLOYER]);
    await direct(keys.w1, "rejectSettlement", [J.J4, 1]);
    await direct(keys.e1, "proposeSettlement", [J.J4, REFUND_EMPLOYER]);
    await direct(keys.e1, "withdrawSettlement", [J.J4, 2]);
    await direct(keys.e1, "proposeSettlement", [J.J4, REFUND_EMPLOYER]);
    await direct(keys.w1, "agreeSettlement", [J.J4, 3, REFUND_EMPLOYER]);
    await direct(keys.e1, "raiseDispute", [J.J8]); // left open

    // ---------------------------------------------------------------- phase C: after work end
    await travelTo(end + 60n);
    beforeJ1Final = await provider.getBlockNumber();
    await relayed(keys.e1, "approveCompletion", [J.J1]);
    await direct(keys.e1, "approveCompletion", [J.J10]);
    await direct(keys.e1, "approveCompletion", [J.J11]);
    // ---------------------------------------------------------------- phase D: after the 72 h window
    await travelTo(end + 72n * 3600n + 60n);
    await direct(keys.w1, "claimPayment", [J.J2]);
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const get = (p: string, u: TestUser) => api.request("GET", p, undefined, u.headers);

  it("internal career of the worker: recognized types only, SlotIn jobs only, tampered terms not counted, contracted hours after workEnd", async () => {
    const r = await get(`/workers/${users.w1.id}/history`, users.w1);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { career, stats, detail } = r.body.history;
    assert.equal(detail, true);
    assert.equal(career.recognizedTotal, 3); // J1 NORMAL, J2 TIMEOUT, J3 DISPUTE_PAID (J10 not SlotIn, J11 tampered)
    assert.deepEqual(career.byCategory, [
      { workCategoryCode: 1, count: 1, latestWorkEnd: (T0 + 7200n).toString(), contractedSeconds: "3600" },
      { workCategoryCode: 3, count: 2, latestWorkEnd: (T0 + 7200n).toString(), contractedSeconds: "3600" },
    ]);
    assert.equal(career.contractedSeconds, "7200");
    assert.equal(career.awaitingWorkEnd, 1); // J3 paid before its workEnd
    assert.equal(career.distinctEmployers, 2);
    assert.deepEqual(new Set(career.recent.map((j: { jobId: string }) => j.jobId)), new Set([J.J1, J.J2, J.J3]));
    assert.deepEqual(career.unverified.map((u: { jobId: string; problems: string[] }) => [u.jobId, u.problems.includes("termsHash"), u.problems.includes("workCategoryCode")]), [[J.J11, true, true]]);
    assert.deepEqual(stats, { hired: 8, paidNormal: 2, paidTimeout: 1, disputeRaised: 3, disputePaid: 1, disputeRefunded: 1, disputeOpen: 1, cancelledMutual: 1, inProgress: 1 });
  });

  it("employer statistics with the same definitions; others see aggregates only", async () => {
    const own = await get(`/employers/${users.e1.id}/history`, users.e1);
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.history.stats, { hired: 7, paidNormal: 2, paidTimeout: 0, disputeRaised: 3, disputePaid: 1, disputeRefunded: 1, disputeOpen: 1, cancelledMutual: 1, inProgress: 1 });
    assert.deepEqual(own.body.history.extra, { created: 9, cancelledBeforeHire: 1, expired: 1, recruiting: 0 });
    assert.equal(own.body.history.unverifiedCount, 1);
    assert.equal(own.body.history.recent.length, 9);
    const seen = await get(`/employers/${users.e1.id}/history`, users.w2);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.history.stats, own.body.history.stats);
    assert.deepEqual(seen.body.history.recent, []);
    // the worker's history: the employer the worker applied to sees aggregates only; others are refused
    const byEmployer = await get(`/workers/${users.w1.id}/history`, users.e1);
    assert.equal(byEmployer.status, 200);
    assert.equal(byEmployer.body.history.detail, false);
    assert.equal(byEmployer.body.history.career.recognizedTotal, 3);
    assert.deepEqual([byEmployer.body.history.career.recent, byEmployer.body.history.career.unverified, byEmployer.body.history.unverifiedCount], [[], [], 1]);
    assert.equal((await get(`/workers/${users.w1.id}/history`, users.e2)).status, 403); // hired w1 on-chain, but w1 never applied in SlotIn
    assert.equal((await get(`/workers/${users.w1.id}/history`, users.w2)).status, 403);
    assert.equal((await get(`/workers/${users.e1.id}/history`, users.e1)).status, 404);
    assert.equal((await api.request("GET", `/employers/${users.e1.id}/history`)).status, 401);
  });

  it("J1 timeline (relayed by execute): requester = signer = actor, submitter = relayer; offers linked; deposit and payout", async () => {
    const r = await get(`/jobs/${J.J1}/timeline`, users.w1);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const t = r.body.timeline;
    const relayerAddr = await relayer.getAddress();
    assert.deepEqual(t.events.map((e: { name: string }) => e.name), ["JobCreated", "WorkerOffered", "OfferWithdrawn", "WorkerOffered", "WorkerHired", "JobFinalized"]);
    for (const e of t.events) {
      assert.deepEqual([e.evidence.route, e.evidence.forwarderCall, e.evidence.verified, e.evidence.requester, e.evidence.submitter], ["FORWARDER", "execute", true, e.actor, relayerAddr], e.name);
      assert.notEqual(e.actor, relayerAddr);
    }
    assert.equal(t.events[4].actor, keys.w1.address);
    assert.match(t.events[4].evidence.signedCall, /^acceptHire\(/);
    assert.deepEqual(t.offers.map((o: { nonce: number; outcome: string }) => [o.nonce, o.outcome]), [[1, "WITHDRAWN"], [2, "HIRED"]]);
    assert.equal(t.terms.integrity.ok, true);
    assert.equal(t.terms.recomputedHash, t.terms.onchainHash);
    assert.deepEqual([t.terms.accepted.offerNonce, t.terms.accepted.matchesOnchain], [2, true]);
    assert.deepEqual([t.deposit.matchesWage, t.deposit.from, t.deposit.amount], [true, keys.e1.address, WAGE.toString()]);
    assert.deepEqual([t.final.completionType, t.final.actor, t.final.recipient, t.payout.matchesAmount], ["NORMAL", keys.e1.address, keys.w1.address, true]);
    assert.equal(t.job.status, "PAID");
    assert.equal(t.explorerTx, null); // localhost: no explorer
    assert.ok(t.events.every((e: { timestamp: string }) => /^[0-9]+$/.test(e.timestamp)));
  });

  it("J3 timeline: requests inside an external executeBatch are matched by replaying the forwarder (skips, same signer, failures)", async () => {
    const t = (await get(`/jobs/${J.J3}/timeline`, users.e1)).body.timeline;
    const outsiderAddr = await outsider.getAddress();
    const dispute = t.events.find((e: { name: string }) => e.name === "DisputeRaised");
    const proposal = t.events.find((e: { name: string }) => e.name === "SettlementProposed");
    assert.deepEqual([dispute.evidence.forwarderCall, dispute.evidence.requester, dispute.evidence.submitter, dispute.evidence.requestIndex, dispute.evidence.verified], ["executeBatch", keys.e1.address, outsiderAddr, 1, true]);
    assert.deepEqual([proposal.evidence.requester, proposal.evidence.requestIndex, BigInt(proposal.evidence.forwarderNonce) - BigInt(dispute.evidence.forwarderNonce)], [keys.e1.address, 2, 1n]);
    const created = t.events.find((e: { name: string }) => e.name === "JobCreated");
    assert.deepEqual([created.evidence.route, created.evidence.requester, created.evidence.submitter], ["DIRECT", keys.e1.address, keys.e1.address]);
    assert.deepEqual(t.settlements.map((s: { nonce: string; result: string; closedBy: { actor: string } }) => [s.nonce, s.result, s.closedBy.actor]), [["1", "AGREED", keys.w1.address]]);
    assert.deepEqual([t.final.completionType, t.final.actor], ["DISPUTE_PAID", keys.w1.address]);
    assert.equal(t.dispute.actor, keys.e1.address);
  });

  it("J4 / J5 linked records: settlements rejected / withdrawn / agreed, cancellations rejected / agreed", async () => {
    const t4 = (await get(`/jobs/${J.J4}/timeline`, users.e1)).body.timeline;
    assert.deepEqual(t4.settlements.map((s: { nonce: string; result: string; closedBy: { actor: string } }) => [s.nonce, s.result, s.closedBy.actor]), [["1", "REJECTED", keys.w1.address], ["2", "WITHDRAWN", keys.e1.address], ["3", "AGREED", keys.w1.address]]);
    assert.equal(t4.final.completionType, "DISPUTE_REFUNDED");
    assert.equal(t4.payout.to, keys.e1.address);
    const t5 = (await get(`/jobs/${J.J5}/timeline`, users.w1)).body.timeline;
    assert.deepEqual(t5.cancellations.map((c: { nonce: string; outcome: string; requester: string }) => [c.nonce, c.outcome, c.requester]), [["1", "REJECTED", keys.w1.address], ["2", "AGREED", keys.e1.address]]);
    assert.equal(t5.final.completionType, "CANCELLED_MUTUAL");
  });

  it("tampered database terms are reported as an integrity failure", async () => {
    const t = (await get(`/jobs/${J.J11}/timeline`, users.e1)).body.timeline;
    assert.equal(t.terms.integrity.ok, false);
    assert.ok(t.terms.integrity.problems.includes("termsHash"));
    assert.notEqual(t.terms.recomputedHash, t.terms.onchainHash);
  });

  it("access: parties only (employer, hired worker); an offered-but-not-hired worker and others are refused; non-SlotIn jobs are not found", async () => {
    assert.equal((await get(`/jobs/${J.J1}/timeline`, users.e1)).status, 200);
    assert.equal((await get(`/jobs/${J.J1}/timeline`, users.w2)).status, 403);
    assert.equal((await get(`/jobs/${J.J1}/timeline`, users.e2)).status, 403);
    assert.equal((await get(`/jobs/${J.J6}/timeline`, users.w2)).status, 403); // offered, rejected
    assert.equal((await get(`/jobs/${J.J6}/timeline`, users.e1)).status, 200);
    assert.equal((await get(`/jobs/${J.J10}/timeline`, users.e1)).status, 404);
    assert.equal((await get(`/jobs/0/timeline`, users.e1)).status, 404);
    assert.equal((await get(`/jobs/${J.J1}/certificate.pdf`, users.w2)).status, 403);
  });

  it("certificate: every §9-2 item and the disclaimer in the data; the PDF is generated for a party and not stored", async () => {
    const base = (await loadJob({ db, history, network: "localhost", recentLimit: 10 }, J.J3))!;
    const data = certificateData(await buildTimeline({ db, history, network: "localhost", recentLimit: 10 }, base), Date.now());
    const text = JSON.stringify(data);
    for (const item of [
      "네트워크", "JobEscrow", "온체인 거래 ID", "사업주 지갑", "근로자 지갑(채용 확정)", "약정 근무 시작", "약정 근무 종료", "약정 급여", "예치 기록", "근무 분야",
      "채용 제안·수락 기록", "상호 취소 요청·응답 기록", "이의 제기 기록", "정산안 제안·동의·거절·철회 기록", "최종 지급·반환 기록", "행위자(actor)",
      "요청자", "제출자", "조회 시점 상태", "salt", "온체인 termsHash", "DB 원문 재계산 해시", "무결성 검증 결과", "채용 수락 시 termsHash·offerNonce", "독립 검증 방법", "유의 사항",
    ]) assert.ok(text.includes(item), item);
    assert.ok(text.includes(keys.e1.address) && text.includes(keys.w1.address) && text.includes(escrowAddr));
    assert.ok(DISCLAIMER.some((d) => d.includes("실제 출퇴근 및 업무 수행 사실")));
    assert.ok(data.sections.some((s) => s.code === base.posting.termsJson)); // canonical JSON verbatim
    const res = await fetch(`${api.base}/jobs/${J.J3}/certificate.pdf`, { headers: users.w1.headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const pdf = Buffer.from(await res.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 10_000);
    // no ligature glyphs (fi / ff / fl): JSON and hashes copied from the PDF must stay byte-exact
    let ligatures = 0;
    for (const m of pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      let t: string;
      try {
        t = inflateSync(Buffer.from(m[1]!, "latin1")).toString("latin1");
      } catch {
        continue;
      }
      if (t.includes("bfrange") || t.includes("bfchar")) ligatures += (t.match(/<0066 006[69cC]>/g) ?? []).length;
    }
    assert.equal(ligatures, 0);
  });

  it("one fixed block per read: events and job state at an earlier block exclude what came later", async () => {
    const earlier = await history.escrowEvents({ names: ["WorkerHired", "JobFinalized"], jobIds: [J.J1] }, beforeJ1Final);
    assert.deepEqual(earlier.map((e) => e.name), ["WorkerHired"]);
    assert.equal((await history.jobAt(J.J1, beforeJ1Final)).status, "HIRED");
    assert.equal((await history.jobAt(J.J1, await provider.getBlockNumber())).status, "PAID");
  });

  it("chunked log reads return exactly what one unbounded read returns", async () => {
    const all = Object.values(J);
    const tip = await provider.getBlockNumber();
    const names = ["JobCreated", "WorkerOffered", "OfferWithdrawn", "OfferRejected", "WorkerHired", "CancellationRequested", "CancellationRejected", "DisputeRaised", "SettlementProposed", "SettlementRejected", "SettlementWithdrawn", "JobFinalized"] as const;
    const one = await history.escrowEvents({ names, jobIds: all }, tip);
    for (const size of [1, 3, 7]) {
      const chunked = ethersHistoryChain({ provider, chainId: 31337, deployBlock: history.deployBlock, escrow: { address: escrowAddr, abi: escAbi }, token: { address: tokenAddr, abi: tokAbi }, forwarder: await fwd.getAddress(), logChunkBlocks: size });
      assert.deepEqual(await chunked.escrowEvents({ names, jobIds: all }, tip), one, `size ${size}`);
    }
    assert.ok(one.length > 50);
  });

  describe("node without historical state (public RPC: recent blocks only)", () => {
    /** a node that serves state only at its latest block, refusing older blocks like PublicNode */
    const archiveError = () => Object.assign(new Error("could not coalesce error"), { info: { error: { code: -32602, message: "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode" } } });
    const recentOnly = (base: HistoryChain, overrides: Partial<HistoryChain> = {}): HistoryChain => {
      const guard = async (blockTag: number) => {
        if (blockTag < (await provider.getBlockNumber())) throw archiveError();
      };
      return {
        ...base,
        jobAt: async (id, b) => (await guard(b), base.jobAt(id, b)),
        forwarderDomain: async (b) => (await guard(b), base.forwarderDomain(b)),
        isTrustedForwarder: async (t, b) => (await guard(b), base.isTrustedForwarder(t, b)),
        ...overrides,
      };
    };
    const timeline = async (chain: HistoryChain, jobId: string) => {
      const deps = { db, history: chain, network: "localhost" as const, recentLimit: 10 };
      return buildTimeline(deps, (await loadJob(deps, jobId))!);
    };

    it("evidence of relayed and batched requests is identical to an archive node's: same requester, signature, nonce and success checks", async () => {
      for (const id of [J.J1, J.J3]) {
        const full = await timeline(history, id);
        const recent = await timeline(recentOnly(history), id);
        assert.deepEqual(recent.events.map((e) => e.evidence), full.events.map((e) => e.evidence), id);
        assert.ok(full.events.some((e) => e.evidence.route === "FORWARDER" && e.evidence.verified));
      }
      // the integrity failures are still found: a request that does not match its execution record is not confirmed
      const j3 = await timeline(recentOnly(history), J.J3);
      assert.ok(j3.events.filter((e) => e.evidence.forwarderCall === "executeBatch").every((e) => e.evidence.verified && e.evidence.requester === e.actor));
    });

    it("a target whose trust could change is read at its execution block; if the node cannot serve it, the requester is NOT confirmed (no assumption)", async () => {
      // treat MockToken as an unknown contract: its trust must be read at the old execution block, which this node refuses
      const unknownToken = recentOnly(history, { token: "0x000000000000000000000000000000000000dEaD" });
      const j3 = await timeline(unknownToken, J.J3);
      const batched = j3.events.filter((e) => e.evidence.forwarderCall === "executeBatch");
      assert.ok(batched.length >= 2);
      for (const e of batched) {
        assert.equal(e.evidence.verified, false);
        assert.equal(e.evidence.requester, null);
        assert.match(e.evidence.reason ?? "", /Forwarder 신뢰 여부를 노드에서 확인할 수 없음/);
      }
      // a single execute to JobEscrow is unaffected
      const j1 = await timeline(unknownToken, J.J1);
      assert.ok(j1.events.every((e) => e.evidence.verified));
    });

    it("other node errors are not swallowed: the read fails instead of producing evidence", async () => {
      const down = recentOnly(history, {
        isTrustedForwarder: async () => {
          throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        },
      });
      await assert.rejects(timeline(down, J.J1), /connection reset/);
      const wrongDomain = recentOnly(history, { forwarderDomain: async (b) => ({ ...(await history.forwarderDomain(b)), chainId: 1n }) });
      await assert.rejects(timeline(wrongDomain, J.J1), /EIP-712 domain does not match/);
    });
  });
});
