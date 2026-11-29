/**
 * Deposit idempotency and recovery (src/modules/postings/deposit.ts, DECISIONS.md §15.19) with CHAIN_CONFIRMATIONS=2,
 * against an in-memory JobEscrow (FakeJobChain) and an in-memory forwarder / relayer (FakeNet below) that executes
 * sponsored createJob / approve / cancelJob / expireJob on the fake chain. Real-chain flow: test/chain/relay-flow.
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { getAddress, hexlify, Interface, randomBytes, type TypedDataDomain, Wallet } from "ethers";
import type { DeploymentRecord } from "../../shared/deployment/verify.ts";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { DEFAULT_RELAY } from "../src/config/env.ts";
import { FORWARD_REQUEST_TYPES, type ForwardRequest, type RelayNetwork, type RelayReceipt } from "../src/chain/relay.ts";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, type FakeRoles, fakeRoles, localEnv, startTestApi, type TestApi } from "./helpers.ts";
import { FakeCareerChain, testCareer } from "./career-helpers.ts";
import { FakeJobChain } from "./job-helpers.ts";
import { makeUser, type TestUser } from "./review-helpers.ts";

const HOUR = 3600n;
const escrowIface = new Interface([
  "function createJob(uint256 wage, uint64 workStart, uint64 workEnd, uint16 workCategoryCode, bytes32 termsHash)",
  "function cancelJob(uint256 jobId)",
  "function expireJob(uint256 jobId)",
]);
const tokenIface = new Interface(["function approve(address spender, uint256 amount) returns (bool)"]);

/** Forwarder + relayer on top of FakeJobChain. `mode`: what happens to the next sends. */
class FakeNet implements RelayNetwork {
  readonly chainId = 31337;
  readonly relayer = Wallet.createRandom().address;
  readonly domain: TypedDataDomain;
  readonly nonces = new Map<string, bigint>();
  readonly receipts = new Map<string, RelayReceipt>();
  /** decoded function names of every transaction sent */
  readonly sent: string[] = [];
  /** ok | sendError (executed on chain, but the send call reports an error) | noReceipt (executed, no receipt in time) */
  mode: "ok" | "sendError" | "noReceipt" = "ok";
  constructor(
    readonly forwarder: string,
    private readonly jobs: FakeJobChain,
    private readonly escrow: string,
  ) {
    this.domain = { name: "SlotInForwarder", version: "1", chainId: 31337, verifyingContract: forwarder };
  }
  async nonce(from: string) {
    return this.nonces.get(from.toLowerCase()) ?? 0n;
  }
  /** verify() calls (1-based) that fail like an unreachable node */
  verifyCalls = 0;
  readonly verifyFailOn = new Set<number>();
  async verify() {
    this.verifyCalls += 1;
    if (this.verifyFailOn.has(this.verifyCalls)) throw new Error("node unreachable");
    return true;
  }
  async latestBlockTime() {
    return this.jobs.time;
  }
  async simulate(req: ForwardRequest) {
    if (req.to.toLowerCase() === this.escrow.toLowerCase()) {
      const tx = escrowIface.parseTransaction({ data: req.data })!;
      if (tx.name === "expireJob" && this.jobs.time < (await this.jobs.getJob(tx.args[0])).workStart) return { ok: false as const, reason: "WorkNotStarted" };
      if (tx.name === "cancelJob" && this.jobs.time >= (await this.jobs.getJob(tx.args[0])).workStart) return { ok: false as const, reason: "WorkAlreadyStarted" };
      if ((tx.name === "cancelJob" || tx.name === "expireJob") && !["FUNDED", "OFFERED"].includes((await this.jobs.getJob(tx.args[0])).status)) return { ok: false as const, reason: "InvalidStatus" };
    }
    return { ok: true as const, gas: 100_000n };
  }
  async feeData() {
    return { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
  }
  async relayerBalance() {
    return 10n ** 30n;
  }
  async send(req: ForwardRequest) {
    const nonce = await this.nonce(req.from);
    this.nonces.set(req.from.toLowerCase(), nonce + 1n);
    let hash = hexlify(randomBytes(32)).toLowerCase();
    if (req.to.toLowerCase() === this.escrow.toLowerCase()) {
      const tx = escrowIface.parseTransaction({ data: req.data })!;
      this.sent.push(tx.name);
      if (tx.name === "createJob") {
        const [wage, workStart, workEnd, workCategoryCode, termsHash] = tx.args;
        hash = this.jobs.createJobs(req.from, [{ wage, workStart, workEnd, workCategoryCode: Number(workCategoryCode), termsHash }]).hash;
      } else {
        this.jobs.mine();
        this.jobs.setStatus(tx.args[0], tx.name === "cancelJob" ? "CANCELLED" : "REFUNDED");
      }
    } else {
      this.sent.push("approve");
      this.jobs.mine();
    }
    this.receipts.set(hash, { status: 1, blockNumber: this.jobs.headNumber, gasUsed: 50_000n, effectiveGasPrice: 1n, executed: [{ signer: getAddress(req.from), nonce, success: true }] });
    if (this.mode === "sendError") throw new Error("connection reset");
    return hash;
  }
  async waitReceipt(hash: string) {
    return this.mode === "noReceipt" ? null : (this.receipts.get(hash) ?? null);
  }
  async receipt(hash: string) {
    return this.receipts.get(hash) ?? null;
  }
}

describe("deposit idempotency and recovery (2 confirmations, fake chain)", () => {
  let db: Db;
  let api: TestApi;
  let jobs: FakeJobChain;
  let net: FakeNet;
  let roles: FakeRoles;
  let record: DeploymentRecord;
  let bossKey: Wallet;
  let boss: TestUser;
  let workplaceId: number;

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    record = await loadDeploymentRecord(localEnv().deploymentFile);
    jobs = new FakeJobChain(record.contracts.JobEscrow.address);
    net = new FakeNet(record.contracts.Forwarder.address, jobs, record.contracts.JobEscrow.address);
    roles = fakeRoles(Wallet.createRandom().address);
    api = await startTestApi(db, { record, roles: roles.roles, jobs, career: testCareer(new FakeCareerChain(Wallet.createRandom().address)), relay: { net, limits: DEFAULT_RELAY }, chainConfirmations: 2 });
    bossKey = new Wallet(Wallet.createRandom().privateKey);
    boss = await makeUser(db, "deposit-boss@example.test", "EMPLOYER", { wallet: bossKey.address });
    roles.grant(boss.wallet!);
    const w = await db.workplace.create({ data: { ownerId: boss.id, businessNumber: "1111111119" } });
    const s = await db.workplaceSubmission.create({ data: { workplaceId: w.id, name: "가상 편의점 데모점", address: "서울시 가상구 1", workCategoryCode: 3, status: "APPROVED" } });
    await db.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: s.id, approvedBusinessNumber: "1111111119" } });
    workplaceId = w.id;
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const req = (method: string, p: string, body: unknown, user = boss) => api.request(method, p, body, user.headers);
  const draft = async (title = "야간 대타") => {
    const d = await req("POST", "/postings", { workplaceId, title, wage: "120000", workStart: String(jobs.time + 24n * HOUR), workEnd: String(jobs.time + 30n * HOUR), externalMonthsMin: 0 });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    return d.body as { posting: { id: number }; createJob: { wage: string; workStart: string; workEnd: string; workCategoryCode: number; termsHash: string } };
  };
  const createJobArgs = (c: Awaited<ReturnType<typeof draft>>["createJob"]) => [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash];
  /** a request signed at the signer's current forwarder nonce (`extraDeadline` makes two signatures differ) */
  async function signed(key: Wallet, to: string, data: string, gas: bigint, extraDeadline = 0n) {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const deadline = (jobs.time > now ? jobs.time : now) + 300n + extraDeadline;
    const nonce = await net.nonce(key.address);
    const signature = await key.signTypedData(net.domain, FORWARD_REQUEST_TYPES, { from: key.address, to, value: 0n, gas, nonce, deadline, data });
    return { request: { from: key.address, to, value: "0", gas: gas.toString(), deadline: deadline.toString(), data, signature } };
  }
  const createJobRequest = (c: Awaited<ReturnType<typeof draft>>["createJob"], extra = 0n) => signed(bossKey, record.contracts.JobEscrow.address, escrowIface.encodeFunctionData("createJob", createJobArgs(c)), 300_000n, extra);
  const relay = (body: unknown, user = boss) => req("POST", "/relay", body, user);
  const recover = (id: number) => req("POST", `/postings/${id}/recover`, {});
  const createJobsSent = () => net.sent.filter((x) => x === "createJob").length;

  it("a sponsored deposit is not linked before 2 confirmations; retrying it is refused (also with lagging or failing logs); recovery links it once", async () => {
    const d = await draft();
    const first = await relay(await createJobRequest(d.createJob));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.relay.status, "SUCCEEDED");
    // the relay answers at 1 confirmation; activation needs 2: pending, not failed
    const act = await req("POST", `/postings/${d.posting.id}/activate`, { txHash: first.body.relay.txHash });
    assert.equal(act.body.error.code, "TX_PENDING");
    const r1 = await recover(d.posting.id);
    assert.equal(r1.body.recovery.state, "PENDING");
    assert.deepEqual(r1.body.recovery.confirmations, { have: 1, need: 2 });
    // a second createJob of the same draft (new signature, next nonce) is refused before anything is sent
    const again = await relay(await createJobRequest(d.createJob));
    assert.equal(again.body.error.code, "DRAFT_ALREADY_DEPOSITED", JSON.stringify(again.body));
    // the log node has not indexed the job yet: the SUCCEEDED request's own receipt still finds it
    jobs.logMode = "lag";
    assert.equal((await relay(await createJobRequest(d.createJob))).body.error.code, "DRAFT_ALREADY_DEPOSITED");
    // the log read fails: refused (503), never read as "no deposit"
    jobs.logMode = "fail";
    const down = await relay(await createJobRequest(d.createJob));
    assert.equal(down.status, 503);
    assert.equal(down.body.error.code, "CHAIN_UNAVAILABLE");
    assert.equal((await recover(d.posting.id)).status, 503);
    jobs.logMode = "ok";
    assert.equal(createJobsSent(), 1);
    // approving the wage again is not sponsored either (the draft is deposited)
    const approve = await relay(await signed(bossKey, record.contracts.MockToken.address, tokenIface.encodeFunctionData("approve", [record.contracts.JobEscrow.address, 120000n]), 120_000n));
    assert.equal(approve.body.error.code, "DRAFT_ALREADY_DEPOSITED");
    // one more block: linked; repeated and concurrent recoveries keep the same link
    jobs.mine();
    const r2 = await recover(d.posting.id);
    assert.equal(r2.body.recovery.state, "ACTIVE", JSON.stringify(r2.body));
    const jobId = r2.body.recovery.jobId;
    assert.equal(r2.body.posting.chainJobId, jobId);
    assert.equal(r2.body.posting.open, true);
    const many = await Promise.all([recover(d.posting.id), recover(d.posting.id), req("POST", `/postings/${d.posting.id}/activate`, { txHash: first.body.relay.txHash })]);
    assert.deepEqual(many.slice(0, 2).map((x) => [x.body.recovery.state, x.body.recovery.jobId]), [["ACTIVE", jobId], ["ACTIVE", jobId]]);
    assert.equal(many[2].body.error.code, "INVALID_STATE"); // already active
    assert.equal((await db.jobPosting.findUniqueOrThrow({ where: { id: d.posting.id } })).chainJobId, jobId);
    // the linked posting is no longer a draft: a createJob of its values matches no draft
    assert.equal((await relay(await createJobRequest(d.createJob))).body.error.code, "RELAY_CHECK_FAILED");
    assert.equal(createJobsSent(), 1);
  });

  it("concurrent createJob requests of one draft: exactly one is sent; another draft with the same terms is not blocked", async () => {
    const d = await draft();
    const [a, b] = await Promise.all([relay(await createJobRequest(d.createJob)), relay(await createJobRequest(d.createJob, 1n))]);
    assert.equal(createJobsSent(), 1, JSON.stringify([a.body, b.body]));
    assert.equal([a, b].filter((x) => x.body.relay?.status === "SUCCEEDED").length, 1);
    assert.equal(jobs.logs.filter((l) => l.termsHash === d.createJob.termsHash).length, 1);
    // a separate draft with identical values has its own salt -> its own termsHash: deposited normally
    const other = await draft();
    assert.notEqual(other.createJob.termsHash, d.createJob.termsHash);
    jobs.mine(2);
    const ok = await relay(await createJobRequest(other.createJob));
    assert.equal(ok.body.relay?.status, "SUCCEEDED", JSON.stringify(ok.body));
    assert.equal(createJobsSent(), 2);
  });

  it("a request still in flight or with an unknown outcome blocks a new deposit; it is never re-sent", async () => {
    const d = await draft();
    net.mode = "noReceipt"; // executed, but no receipt within the wait: UNKNOWN
    const first = await relay(await createJobRequest(d.createJob));
    assert.equal(first.status, 202);
    assert.equal(first.body.relay.status, "UNKNOWN");
    net.mode = "ok";
    jobs.logMode = "lag"; // and the log node has not indexed the job: the receipt (read on refresh) still shows it
    const again = await relay(await createJobRequest(d.createJob));
    assert.notEqual(again.status, 200);
    assert.ok(["DRAFT_ALREADY_DEPOSITED", "RELAY_BUSY"].includes(again.body.error.code), JSON.stringify(again.body));
    assert.equal(createJobsSent(), 1);

    // a send error after which the forwarder nonce was used: the outcome cannot be attributed
    const d2 = await draft("주말 오전");
    jobs.logMode = "ok";
    jobs.mine(3);
    net.mode = "sendError";
    const lost = await relay(await createJobRequest(d2.createJob));
    assert.equal(lost.body.relay.status, "UNKNOWN");
    net.mode = "ok";
    jobs.logMode = "lag"; // the job exists, but the scan does not show it
    const r = await recover(d2.posting.id);
    assert.equal(r.body.recovery?.state, "UNRESOLVED", JSON.stringify(r.body));
    const blocked = await relay(await createJobRequest(d2.createJob));
    assert.equal(blocked.body.error.code, "DEPOSIT_UNRESOLVED", JSON.stringify(blocked.body));
    // even after the signed deadline: an empty scan is no proof, still refused
    jobs.time += 3600n;
    api.clock.now += 3_600_000;
    assert.equal((await relay(await createJobRequest(d2.createJob))).body.error.code, "DEPOSIT_UNRESOLVED");
    assert.equal(createJobsSent(), 2);
    // once the log node shows the job it is found (and linked if still possible)
    jobs.logMode = "ok";
    jobs.mine();
    const found = await recover(d2.posting.id);
    assert.equal(found.body.recovery.state, "ACTIVE", JSON.stringify(found.body));
  });

  it("an unresolved draft stays recoverable: status checks keep working, and a job that appears after workStart is listed and refunded", async () => {
    const d = await draft();
    net.mode = "sendError"; // executed on chain, the send call reported an error: outcome cannot be attributed
    assert.equal((await relay(await createJobRequest(d.createJob))).body.relay.status, "UNKNOWN");
    net.mode = "ok";
    jobs.logMode = "lag";
    for (let i = 0; i < 2; i++) assert.equal((await recover(d.posting.id)).body.recovery.state, "UNRESOLVED"); // repeatable
    const refused = await relay(await createJobRequest(d.createJob, 1n));
    assert.equal(refused.body.error.code, "DEPOSIT_UNRESOLVED");
    assert.match(refused.body.error.message, /may already have been executed/);
    // the decision was taken on a complete log read, not on remembered ranges
    assert.ok(jobs.scans.some((x) => x.fresh));
    // later the log node shows the job, but the work start has passed: not activated, listed for refund
    jobs.time = BigInt(d.createJob.workStart) + 5n;
    jobs.logMode = "ok";
    jobs.mine();
    const r = await recover(d.posting.id);
    assert.equal(r.body.recovery.state, "EXPIRED", JSON.stringify(r.body));
    assert.equal(r.body.recovery.others.length, 1);
    const list = await req("GET", "/employer/unlinked-jobs", undefined);
    const row = list.body.jobs.find((j: { postingId: number }) => j.postingId === d.posting.id);
    assert.deepEqual([row?.reason, row?.action], ["DRAFT_EXPIRED", "expireJob"], JSON.stringify(list.body));
    const expire = await relay(await signed(bossKey, record.contracts.JobEscrow.address, escrowIface.encodeFunctionData("expireJob", [BigInt(row.jobId)]), 200_000n));
    assert.equal(expire.body.relay?.status, "SUCCEEDED", JSON.stringify(expire.body));
    assert.equal((await req("GET", "/employer/unlinked-jobs", undefined)).body.jobs.length, 0);
    assert.equal(createJobsSent(), 1);
  });

  it("SLOT balance: approve and createJob refused below the wage; approve 0 always sponsored", async () => {
    const d = await draft();
    jobs.balances.set(boss.wallet!.toLowerCase(), 0n);
    const approve = await relay(await signed(bossKey, record.contracts.MockToken.address, tokenIface.encodeFunctionData("approve", [record.contracts.JobEscrow.address, 120000n]), 120_000n));
    assert.equal(approve.body.error.code, "INSUFFICIENT_BALANCE");
    assert.equal((await relay(await createJobRequest(d.createJob))).body.error.code, "INSUFFICIENT_BALANCE");
    assert.deepEqual(net.sent, []);
    const revoke = await relay(await signed(bossKey, record.contracts.MockToken.address, tokenIface.encodeFunctionData("approve", [record.contracts.JobEscrow.address, 0n]), 120_000n));
    assert.equal(revoke.body.relay?.status, "SUCCEEDED", JSON.stringify(revoke.body));
    jobs.balances.set(boss.wallet!.toLowerCase(), 120000n);
    jobs.mine(2);
    assert.equal((await relay(await createJobRequest(d.createJob))).body.relay?.status, "SUCCEEDED");
  });

  it("expired drafts and duplicate jobs: no activation after workStart; unlinked jobs listed with the refund the chain allows; refunded ones not listed", async () => {
    // A: linked, plus a duplicate job of the same draft (e.g. the incident's retry)
    const a = await draft("A");
    const ja = jobs.createJobs(boss.wallet!, [a.createJob]);
    const dup = jobs.createJobs(boss.wallet!, [a.createJob]);
    jobs.mine();
    const act = await req("POST", `/postings/${a.posting.id}/activate`, { txHash: dup.hash });
    assert.equal(act.status, 200, JSON.stringify(act.body));
    assert.equal(act.body.posting.chainJobId, ja.jobIds[0].toString()); // the earliest valid FUNDED job, not the given one
    assert.deepEqual(act.body.recovery.others.map((o: { jobId: string }) => o.jobId), [dup.jobIds[0].toString()]);
    // B: deposited and confirmed but not activated yet (screen closed): its job is the deposit in progress
    const b = await draft("B");
    jobs.createJobs(boss.wallet!, [b.createJob]);
    // C: deposited, then the work start passed before activation
    const c = await draft("C");
    const jc = jobs.createJobs(boss.wallet!, [{ ...c.createJob, workStart: c.createJob.workStart }]);
    // D: deposited just now (1 confirmation)
    const dd = await draft("D");
    jobs.mine();
    jobs.createJobs(boss.wallet!, [dd.createJob]);

    let list = await req("GET", "/employer/unlinked-jobs", undefined);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(
      list.body.jobs.map((j: { jobId: string; reason: string; action: string }) => [j.jobId, j.reason, j.action]),
      [[dup.jobIds[0].toString(), "DUPLICATE", "cancelJob"]],
    );
    assert.equal(list.body.confirming, 1); // D: not listed while confirming
    // B and C are their drafts' pending links (not unlinked)
    // the work start passes: C cannot be activated any more; its job is refundable with expireJob
    jobs.time = BigInt(a.createJob.workStart) + 10n; // chain time only (the session stays valid)
    const rc = await recover(c.posting.id);
    assert.equal(rc.body.recovery?.state, "EXPIRED", JSON.stringify(rc.body));
    assert.equal(rc.body.posting.chainJobId, null);
    list = await req("GET", "/employer/unlinked-jobs", undefined);
    const rows = Object.fromEntries(list.body.jobs.map((j: { jobId: string; reason: string; action: string }) => [j.jobId, [j.reason, j.action]]));
    assert.deepEqual(rows[jc.jobIds[0].toString()], ["DRAFT_EXPIRED", "expireJob"]);
    assert.deepEqual(rows[dup.jobIds[0].toString()], ["DUPLICATE", "expireJob"]);
    // refund the duplicate (sponsored expireJob): not listed again, counted as finished; a second refund is refused
    const expire = async () => relay(await signed(bossKey, record.contracts.JobEscrow.address, escrowIface.encodeFunctionData("expireJob", [dup.jobIds[0]]), 200_000n));
    assert.equal((await expire()).body.relay?.status, "SUCCEEDED");
    list = await req("GET", "/employer/unlinked-jobs", undefined);
    assert.equal(list.body.jobs.some((j: { jobId: string }) => j.jobId === dup.jobIds[0].toString()), false);
    assert.ok(list.body.finished >= 1);
    assert.equal((await expire()).body.error.code, "RELAY_SIMULATION_FAILED");
    // the linked posting A keeps its link
    assert.equal((await recover(a.posting.id)).body.recovery.jobId, ja.jobIds[0].toString());
    // another employer sees none of these jobs
    const other = await makeUser(db, "deposit-boss2@example.test", "EMPLOYER");
    roles.grant(other.wallet!);
    assert.deepEqual((await req("GET", "/employer/unlinked-jobs", undefined, other)).body.jobs, []);
  });

  it("an expired draft is not deposited; the employer postings list carries the drafts' deposit attempts", async () => {
    const d = await draft();
    jobs.time = BigInt(d.createJob.workStart);
    assert.equal((await relay(await createJobRequest(d.createJob))).body.error.code, "DRAFT_EXPIRED");
    assert.equal((await recover(d.posting.id)).body.recovery.state, "EXPIRED");
    const fresh = await draft("새 공고");
    const sent = await relay(await createJobRequest(fresh.createJob));
    assert.equal(sent.body.relay.status, "SUCCEEDED");
    const list = await req("GET", "/employer/postings", undefined);
    const row = list.body.postings.find((p: { id: number }) => p.id === fresh.posting.id);
    assert.deepEqual(row.depositAttempts.map((x: { relayId: number; status: string }) => [x.relayId, x.status]), [[sent.body.relay.id, "SUCCEEDED"]]);
    assert.deepEqual(list.body.postings.find((p: { id: number }) => p.id === d.posting.id).depositAttempts, []);
  });

  it("a node error inside the send queue (before sending) closes the request: nothing sent, the user is not left busy", async () => {
    const d = await draft();
    net.verifyFailOn.add(net.verifyCalls + 2); // the check before recording passes, the send queue's verify fails
    const first = await relay(await createJobRequest(d.createJob));
    assert.equal(first.status, 503, JSON.stringify(first.body));
    const row = await db.relayRequest.findFirstOrThrow({ where: { userId: boss.id }, orderBy: { id: "desc" } });
    assert.equal(row.status, "REJECTED");
    assert.match(row.failureReason ?? "", /^RELAY_UNAVAILABLE: not sent/);
    assert.equal(createJobsSent(), 0);
    const second = await relay(await createJobRequest(d.createJob, 1n)); // signed again (same nonce, new deadline)
    assert.equal(second.body.relay?.status, "SUCCEEDED", JSON.stringify(second.body));
    assert.equal(createJobsSent(), 1);
  });

  it("startup recovery: a request left RECEIVED may have been sent — it becomes UNKNOWN, not REJECTED", async () => {
    const d = await draft();
    await db.relayRequest.create({
      data: { userId: boss.id, requestDigest: "0x" + "ab".repeat(32), signer: getAddress(boss.wallet!), target: record.contracts.JobEscrow.address, forwarderNonce: "0", deadline: jobs.time + 300n, functionName: "JobEscrow.createJob", requestJson: JSON.stringify({ data: escrowIface.encodeFunctionData("createJob", createJobArgs(d.createJob)) }) },
    });
    await (api.app.locals.relay as { recover(): Promise<void> }).recover();
    const row = await db.relayRequest.findFirstOrThrow({ where: { userId: boss.id } });
    assert.equal(row.status, "UNKNOWN"); // nonce 0 unused, deadline not passed: still undecided
    assert.equal((await relay(await createJobRequest(d.createJob))).body.error.code, "DEPOSIT_PENDING");
    // after the signed deadline with the nonce unused it was never executed: the draft may be deposited
    jobs.time += 3600n;
    api.clock.now += 3_600_000;
    const r = await recover(d.posting.id);
    assert.equal(r.body.recovery.state, "NOT_DEPOSITED", JSON.stringify(r.body));
    assert.equal((await db.relayRequest.findFirstOrThrow({ where: { userId: boss.id } })).status, "REJECTED");
  });
});
