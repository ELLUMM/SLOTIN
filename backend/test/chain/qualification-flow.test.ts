/**
 * Hiring conditions on the isolated test node (npm run test:chain, port 8547; IMPLEMENTATION_PLAN C1–C3) with real
 * CareerSBTs and real JobEscrow trades:
 *   w1: SBT 4 months in category 3; SlotIn: 2 NORMAL + 1 DISPUTE_PAID paid before workEnd in category 3 (= 3 settled
 *       trades), 1 NORMAL in category 1, 1 NORMAL whose DB terms were tampered (not counted)
 *   w2: SBT 12 months in category 3, no SlotIn trades
 * Postings P1 (12 months OR 3 trades), P2 (12 AND 3), P3 (0 OR 4 trades), P4 (category 1, 2 trades).
 * Checks: verdicts and aggregate-only evidence, re-verification after revocation (hire check and the sponsored
 * hireWorker check), unverifiable when the history cannot be read (OR with a verified external hit still passes),
 * one read of each worker per request, the career summary (SBT and SlotIn kept apart).
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, keccak256, parseEther, Wallet } from "ethers";
import { encodeMonths } from "../../../shared/career/credential.ts";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor } from "../../../shared/career/typed-data.ts";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import { buildTermsDocument, canonicalTermsJson, generateSalt } from "../../../shared/terms/terms.ts";
import { ethersCareerChain } from "../../src/chain/career.ts";
import { ethersHistoryChain, type HistoryChain } from "../../src/chain/history.ts";
import { ethersJobChain } from "../../src/chain/jobs.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { checkAccept, checkHire } from "../../src/modules/postings/relay-checks.ts";
import { fakeCareerRecord, FakeCareerChain, POLICY_HASH, testCareer } from "../career-helpers.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { makeUser, type TestUser } from "../review-helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547") throw new Error("run with `npm run test:chain` (isolated node on port 8547)");
const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never[]; bytecode: string };
const WAGE = parseEther("10");

describe("hiring conditions with real SBTs and trades (isolated test node)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let api: TestApi;
  let failingApi: TestApi;
  let history: HistoryChain;
  let escrow: Contract;
  let sbt: Contract;
  let deps: Parameters<typeof checkHire>[0];
  const keys = {} as Record<"e1" | "w1" | "w2", Wallet>;
  const users = {} as Record<"e1" | "w1" | "w2", TestUser>;
  let workplaceId = 0;
  const P: Record<string, { id: number; jobId: string }> = {};
  const counters = { snapshot: 0, escrowEvents: 0 };

  const now = async () => BigInt((await provider.getBlock("latest"))!.timestamp);
  const travelTo = async (t: bigint) => {
    const n = await now();
    if (t > n) await provider.send("evm_increaseTime", [Number(t - n)]);
    await provider.send("evm_mine", []);
  };
  const send = async (p: Promise<{ wait(): Promise<unknown> }>) => (await p).wait();
  const as = (k: Wallet) => escrow.connect(k) as Contract;

  /** createJob + a SlotIn posting row (DB copies = the hashed qualification). */
  async function job(name: string, cat: number, start: bigint, end: bigint, q: { externalMonthsMin: number; slotinCountMin: number; combine: "AND" | "OR" } = { externalMonthsMin: 0, slotinCountMin: 0, combine: "AND" }) {
    const doc = buildTermsDocument({
      chainId: 31337,
      escrow: await escrow.getAddress(),
      employer: keys.e1.address,
      wage: WAGE.toString(),
      workStart: start.toString(),
      workEnd: end.toString(),
      workCategoryCode: cat,
      workplaceName: "가상 사업장",
      workLocation: "서울시 가상구 1",
      title: `${name} 공고`,
      qualification: q,
      salt: generateSalt(),
    });
    const json = canonicalTermsJson(doc);
    const hash = keccak256(new TextEncoder().encode(json));
    const r = (await send(as(keys.e1).getFunction("createJob")(WAGE, start, end, cat, hash))) as { logs: { topics: string[] }[] };
    const jobId = BigInt(r.logs.find((l) => l.topics[0] === escrow.interface.getEvent("JobCreated")!.topicHash)!.topics[1]!).toString();
    const p = await db.jobPosting.create({
      data: { workplaceId, wage: doc.wage, workStart: start, workEnd: end, termsJson: json, termsSalt: doc.salt, termsSchemaVersion: "1", title: doc.title, workplaceName: doc.workplaceName, workLocation: doc.workLocation, externalMonthsMin: q.externalMonthsMin, slotinCountMin: q.slotinCountMin, qualificationCombine: q.combine, chainJobId: jobId, activatedAt: new Date() },
    });
    P[name] = { id: p.id, jobId };
    return { jobId, hash };
  }
  async function hired(name: string, cat: number, start: bigint, end: bigint) {
    const j = await job(name, cat, start, end);
    await send(as(keys.e1).getFunction("hireWorker")(j.jobId, keys.w1.address));
    await send(as(keys.w1).getFunction("acceptHire")(j.jobId, 1, j.hash));
    return j.jobId;
  }
  async function issue(k: Wallet, months: number[]) {
    const m = encodeMonths(months);
    const jsonCid = "bafkrei" + "a".repeat(52);
    const jsonHash = keccak256(new TextEncoder().encode(`credential ${k.address}`));
    const deadline = (await now()) + 3600n;
    const value = { owner: k.address, tokenId: 0n, targetVersion: 1n, jsonHash, cidHash: keccak256(new TextEncoder().encode(jsonCid)), months: m, policyHash: POLICY_HASH, nonce: 0n, deadline };
    const sig = await k.signTypedData(domainFor(CONSENT_DOMAIN, 31337, await sbt.getAddress()), CONSENT_TYPES, value);
    await send(sbt.getFunction("issue")(k.address, jsonHash, jsonCid, m, deadline, sig));
  }

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1 });
    const accounts: string[] = await provider.send("eth_accounts", []);
    const admin = await provider.getSigner(0);
    const fa = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
    const ma = await artifact("contracts/MockToken.sol/MockToken.json");
    const ea = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
    const ca = await artifact("contracts/CareerSBT.sol/CareerSBT.json");
    const f = await (await new ContractFactory(fa.abi, fa.bytecode, admin).deploy("SlotInForwarder")).waitForDeployment();
    const deployBlock = await provider.getBlockNumber();
    const t = await (await new ContractFactory(ma.abi, ma.bytecode, admin).deploy(await f.getAddress())).waitForDeployment();
    const e = await (await new ContractFactory(ea.abi, ea.bytecode, admin).deploy(await t.getAddress(), await f.getAddress())).waitForDeployment();
    const s = await (await new ContractFactory(ca.abi, ca.bytecode, admin).deploy(accounts[0], POLICY_HASH, await f.getAddress())).waitForDeployment();
    escrow = new Contract(await e.getAddress(), ea.abi, admin);
    sbt = new Contract(await s.getAddress(), ca.abi, admin);
    for (const k of ["e1", "w1", "w2"] as const) {
      keys[k] = new Wallet(Wallet.createRandom().privateKey, provider);
      await send(admin.sendTransaction({ to: keys[k].address, value: parseEther("10") }));
    }
    await send(escrow.getFunction("grantEmployer")(keys.e1.address));
    const token = new Contract(await t.getAddress(), ma.abi, keys.e1);
    await send(token.getFunction("faucet")());
    await send(token.getFunction("approve")(await e.getAddress(), parseEther("1000")));
    await issue(keys.w1, [0, 0, 4, 0, 0]);
    await issue(keys.w2, [0, 0, 12, 0, 0]);

    db = await emptyTestDb();
    users.e1 = await makeUser(db, "e1@example.test", "EMPLOYER", { wallet: keys.e1.address });
    users.w1 = await makeUser(db, "w1@example.test", "WORKER", { wallet: keys.w1.address });
    users.w2 = await makeUser(db, "w2@example.test", "WORKER", { wallet: keys.w2.address });
    const w = await db.workplace.create({ data: { ownerId: users.e1.id, businessNumber: "1111111119" } });
    const sub = await db.workplaceSubmission.create({ data: { workplaceId: w.id, name: "가상 편의점", address: "서울시 가상구 1", workCategoryCode: 3, status: "APPROVED" } });
    await db.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: sub.id, approvedBusinessNumber: "1111111119" } });
    workplaceId = w.id;

    const real = ethersHistoryChain({ provider, chainId: 31337, deployBlock, escrow: { address: await e.getAddress(), abi: ea.abi }, token: { address: await t.getAddress(), abi: ma.abi }, forwarder: await f.getAddress(), logChunkBlocks: 0 });
    // counting wrapper (reads per request) and a failing one (history unreadable)
    history = Object.assign(Object.create(real) as HistoryChain, {
      snapshot: () => ((counters.snapshot += 1), real.snapshot()),
      escrowEvents: (q: Parameters<HistoryChain["escrowEvents"]>[0], b: number) => ((counters.escrowEvents += 1), real.escrowEvents(q, b)),
    });
    const failing = Object.assign(Object.create(real) as HistoryChain, { escrowEvents: () => Promise.reject(new Error("rpc down")) });
    const careerChain = ethersCareerChain({ provider, address: await s.getAddress(), abi: ca.abi, chainId: 31337, policyHash: POLICY_HASH, deployBlock: 0 });
    const career = testCareer(careerChain, { record: { ...fakeCareerRecord(new FakeCareerChain(accounts[0])), address: await s.getAddress(), abi: ca.abi } });
    const record = { chainId: 31337, deployBlock, forwarderDomain: { name: "SlotInForwarder", version: "1" }, contracts: { Forwarder: { address: await f.getAddress(), abi: fa.abi }, MockToken: { address: await t.getAddress(), abi: ma.abi }, JobEscrow: { address: await e.getAddress(), abi: ea.abi } } } as unknown as DeploymentRecord;
    const jobs = ethersJobChain({ provider, escrow: await e.getAddress(), abi: ea.abi, chainId: 31337, token: await t.getAddress() });
    const roles = { admin: () => escrow.getFunction("admin")() as Promise<string>, isEmployer: (x: string) => escrow.getFunction("isEmployer")(x) as Promise<boolean> };
    api = await startTestApi(db, { record, history, jobs, career, roles });
    failingApi = await startTestApi(db, { record, history: failing, jobs, career, roles });
    deps = { db, roles, jobs, career: careerChain, history, log: () => {} };

    // ---- w1's SlotIn history: 2 NORMAL + 1 DISPUTE_PAID (before workEnd) in category 3, 1 NORMAL in category 1, 1 tampered
    const T0 = await now();
    const [start, end, far] = [T0 + 3600n, T0 + 7200n, T0 + 60n * 86400n];
    const a = await hired("A", 3, start, end);
    const b = await hired("B", 3, start, end);
    const c = await hired("C", 3, start, far);
    const d = await hired("D", 1, start, end);
    const x = await hired("X", 3, start, end);
    const px = await db.jobPosting.findUniqueOrThrow({ where: { id: P.X!.id } });
    await db.jobPosting.update({ where: { id: px.id }, data: { termsJson: px.termsJson.replace('"title":"X 공고"', '"title":"X 공고 변경"') } });
    await travelTo(start + 60n);
    await send(as(keys.e1).getFunction("raiseDispute")(c));
    await send(as(keys.e1).getFunction("proposeSettlement")(c, 1));
    await send(as(keys.w1).getFunction("agreeSettlement")(c, 1, 1));
    await travelTo(end + 60n);
    for (const id of [a, b, d, x]) await send(as(keys.e1).getFunction("approveCompletion")(id));

    // ---- recruiting postings with conditions
    const s2 = (await now()) + 86400n;
    await job("P1", 3, s2, s2 + 3600n, { externalMonthsMin: 12, slotinCountMin: 3, combine: "OR" });
    await job("P2", 3, s2, s2 + 3600n, { externalMonthsMin: 12, slotinCountMin: 3, combine: "AND" });
    await job("P3", 3, s2, s2 + 3600n, { externalMonthsMin: 0, slotinCountMin: 4, combine: "OR" });
    await job("P4", 1, s2, s2 + 3600n, { externalMonthsMin: 0, slotinCountMin: 2, combine: "AND" });
  });
  after(async () => {
    await api?.close();
    await failingApi?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const apply = (name: string, u: TestUser, a = api) => a.request("POST", `/postings/${P[name]!.id}/applications`, {}, u.headers);

  it("verdicts: OR met by SlotIn settled trades (dispute-paid before workEnd counts), AND / higher counts / other category refused", async () => {
    const r1 = await apply("P1", users.w1);
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    assert.deepEqual([r1.body.qualification.external, r1.body.qualification.slotin], [
      { status: "NOT_MET", required: 12, value: 4 },
      { status: "MET", required: 3, value: 3, unverifiedExcluded: 1 },
    ]);
    assert.ok(r1.body.qualification.basis.blockNumber > 0);
    assert.match((await apply("P2", users.w1)).body.error.message, /NOT_ENOUGH_MONTHS/);
    assert.match((await apply("P3", users.w1)).body.error.message, /NOT_ENOUGH_SLOTIN/);
    assert.match((await apply("P4", users.w1)).body.error.message, /NOT_ENOUGH_SLOTIN/); // 1 trade in category 1
    assert.equal((await apply("P1", users.w2)).status, 201); // 12 months
    assert.match((await apply("P2", users.w2)).body.error.message, /NOT_ENOUGH_SLOTIN/);
  });

  it("the employer sees aggregates, requirements, statuses and the basis block — no job ids or transaction hashes", async () => {
    const list = await api.request("GET", `/postings/${P.P1!.id}/applications`, undefined, users.e1.headers);
    assert.equal(list.status, 200);
    const w1 = list.body.applications.find((a: { workerId: number }) => a.workerId === users.w1.id);
    assert.deepEqual([w1.qualification.verdict, w1.qualification.slotin.value, w1.qualification.external.value], ["QUALIFIED", 3, 4]);
    const text = JSON.stringify(list.body);
    assert.equal(/0x[0-9a-f]{64}/i.test(text), false); // no hashes
    assert.equal(text.includes(`"jobId"`), false);
  });

  it("re-verified on-chain at hiring: revoked after applying -> the hire check, sponsored hireWorker and acceptHire checks refuse; a trade already hired is unaffected", async () => {
    const check = (u: TestUser) => api.request("POST", `/postings/${P.P1!.id}/hire-check`, { workerId: u.id }, users.e1.headers);
    assert.equal((await check(users.w1)).status, 200);
    // H: hired before the revocation (completes normally afterwards)
    const t = await now();
    const h = await hired("H", 3, t + 600n, t + 1200n);
    const asUser = async (u: TestUser) => db.user.findUniqueOrThrow({ where: { id: u.id } });
    await checkAccept(deps, await asUser(users.w1)); // ACTIVE before the revocation
    const tokenId = (await sbt.getFunction("tokenOf")(keys.w1.address)) as bigint;
    await send(sbt.getFunction("revoke")(tokenId, 1));
    const refused = await check(users.w1);
    assert.deepEqual([refused.status, refused.body.error.code], [409, "NOT_QUALIFIED"]);
    assert.match(refused.body.error.message, /CREDENTIAL_REVOKED/); // SlotIn trades do not override the base eligibility
    const employer = await db.user.findUniqueOrThrow({ where: { id: users.e1.id } });
    await assert.rejects(checkHire(deps, employer, { jobId: BigInt(P.P1!.jobId), worker: keys.w1.address }), (e: { code?: string }) => e.code === "NOT_QUALIFIED");
    await checkHire(deps, employer, { jobId: BigInt(P.P1!.jobId), worker: keys.w2.address }); // w2 still qualifies
    // acceptance: ACTIVE SBT only (w1 revoked -> refused; w2 active -> allowed)
    await assert.rejects(checkAccept(deps, await asUser(users.w1)), (e: { code?: string }) => e.code === "NOT_QUALIFIED");
    await checkAccept(deps, await asUser(users.w2));
    // the trade hired before the revocation is not affected: it completes and pays
    await travelTo(t + 1260n);
    await send(as(keys.e1).getFunction("approveCompletion")(h));
    assert.equal(Number((await escrow.getFunction("getJob")(h)).status), 5); // PAID
  });

  it("history unreadable: never 0 trades — OR with a verified external hit passes, otherwise unverifiable (503)", async () => {
    const q3 = await failingApi.request("GET", `/postings/${P.P3!.id}/eligibility`, undefined, users.w2.headers);
    assert.deepEqual([q3.body.qualification.verdict, q3.body.qualification.slotin.status, q3.body.qualification.slotin.value], ["UNVERIFIABLE", "UNKNOWN", null]);
    const p1 = await failingApi.request("GET", `/postings/${P.P1!.id}/eligibility`, undefined, users.w2.headers);
    assert.equal(p1.body.qualification.verdict, "QUALIFIED"); // 12 months verified
    const before = await db.application.count();
    const r = await apply("P3", users.w2, failingApi);
    assert.deepEqual([r.status, r.body.error.code], [503, "QUALIFICATION_UNVERIFIABLE"]);
    assert.equal(await db.application.count(), before);
  });

  it("the eligibility preview reads each worker once per request, whatever the number of postings", async () => {
    counters.snapshot = 0;
    counters.escrowEvents = 0;
    const r = await api.request("GET", "/postings/eligibility", undefined, users.w2.headers);
    assert.equal(r.status, 200);
    assert.ok(Object.keys(r.body.eligibility).length >= 9);
    assert.equal(counters.snapshot, 1); // one block for the request
    assert.ok(counters.escrowEvents <= 2, `escrowEvents ${counters.escrowEvents}`); // WorkerHired + the rest, once
  });

  it("career summary: the external SBT and the internal SlotIn career side by side, kept apart (revocation does not touch trades)", async () => {
    const s = await api.request("GET", "/career/summary", undefined, users.w1.headers);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.summary.external.state, "REVOKED");
    assert.deepEqual(s.body.summary.external.months, [0, 0, 4, 0, 0]);
    assert.equal(s.body.summary.internal.recognizedTotal, 5); // A, B, C, H (category 3) + D (category 1); X unverified
    assert.deepEqual(s.body.summary.internal.byCategory.map((c: { workCategoryCode: number; count: number }) => [c.workCategoryCode, c.count]), [[1, 1], [3, 4]]);
    assert.equal(s.body.summary.internal.awaitingWorkEnd, 1);
    assert.equal(s.body.summary.internal.unverified.length, 1);
    assert.equal((await api.request("GET", "/career/summary", undefined, users.e1.headers)).status, 403);
  });
});
