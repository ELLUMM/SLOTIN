/**
 * Postings, activation, applications and hiring checks (MVP M3, DECISIONS.md §15.9) against fake JobEscrow
 * and CareerSBT reads. Real-chain flow: test/chain/postings-flow.test.ts.
 */
import assert from "node:assert/strict";
import { checkAccept } from "../src/modules/postings/relay-checks.ts";
import { after, beforeEach, describe, it } from "node:test";
import { Interface, keccak256, Wallet } from "ethers";
import { parseCanonicalTerms } from "../../shared/terms/terms.ts";
import { decodeJobsCreated } from "../src/chain/jobs.ts";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, type FakeRoles, fakeRoles, startTestApi, type TestApi } from "./helpers.ts";
import { FakeCareerChain, testCareer } from "./career-helpers.ts";
import { FakeJobChain } from "./job-helpers.ts";
import { makeUser, type TestUser } from "./review-helpers.ts";

const HOUR = 3600n;

describe("postings, applications and hiring checks (fake chain)", () => {
  let db: Db;
  let api: TestApi;
  let jobs: FakeJobChain;
  let career: FakeCareerChain;
  let roles: FakeRoles;
  let boss: TestUser;
  let worker: TestUser;
  let workplaceId: number;

  async function approvedWorkplace(owner: TestUser, category = 3, number = "1111111119") {
    const w = await db.workplace.create({ data: { ownerId: owner.id, businessNumber: number } });
    const s = await db.workplaceSubmission.create({ data: { workplaceId: w.id, name: "가상 편의점 데모점", address: "서울시 가상구 1", workCategoryCode: category, status: "APPROVED" } });
    await db.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: s.id, approvedBusinessNumber: number } });
    return w.id;
  }

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    jobs = new FakeJobChain();
    career = new FakeCareerChain(Wallet.createRandom().address);
    const adminWallet = Wallet.createRandom().address;
    roles = fakeRoles(adminWallet);
    api = await startTestApi(db, { roles: roles.roles, jobs, career: testCareer(career) });
    boss = await makeUser(db, "boss@example.test", "EMPLOYER");
    roles.grant(boss.wallet!);
    worker = await makeUser(db, "worker@example.test", "WORKER");
    workplaceId = await approvedWorkplace(boss);
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);
  const draft = (over: Record<string, unknown> = {}, user = boss) =>
    req("POST", "/postings", { workplaceId, title: "야간 대타", wage: "120000", workStart: String(jobs.time + 24n * HOUR), workEnd: String(jobs.time + 30n * HOUR), externalMonthsMin: 3, ...over }, user);
  /** draft -> createJob (as the posting says, or with changes) -> activate */
  async function active(over: Record<string, unknown> = {}) {
    const d = await draft(over);
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const c = d.body.createJob;
    const tx = jobs.createJobs(boss.wallet!, [c]);
    const a = await req("POST", `/postings/${d.body.posting.id}/activate`, { txHash: tx.hash }, boss);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    return a.body.posting;
  }

  it("draft: terms v1 with the workplace's approved industry; conditions (default slotinCountMin 0, AND; recent-work refused); access", async () => {
    const d = await draft({ breakMinutes: 0, duties: "진열, 계산" });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const doc = parseCanonicalTerms(d.body.posting.termsJson);
    assert.equal(doc.workCategoryCode, "3");
    assert.deepEqual(doc.qualification, { externalMonthsMin: "3", slotinCountMin: "0", combine: "AND" });
    assert.equal(doc.breakMinutes, "0");
    assert.equal(doc.employer, boss.wallet!.toLowerCase());
    assert.equal(doc.escrow, jobs.escrow.toLowerCase());
    assert.equal(d.body.createJob.termsHash, keccak256(new TextEncoder().encode(d.body.posting.termsJson)));
    assert.equal(d.body.posting.chainJobId, null);
    // C: the SlotIn condition and AND / OR are inputs (hashed in the v1 terms, copied to the DB columns)
    const c = await draft({ slotinCountMin: 2, combine: "OR" });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.deepEqual(parseCanonicalTerms(c.body.posting.termsJson).qualification, { externalMonthsMin: "3", slotinCountMin: "2", combine: "OR" });
    assert.deepEqual(c.body.posting.conditions, { externalMonthsMin: 3, slotinCountMin: 2, combine: "OR" });
    const row = await db.jobPosting.findUniqueOrThrow({ where: { id: c.body.posting.id } });
    assert.deepEqual([row.slotinCountMin, row.qualificationCombine], [2, "OR"]);
    // recent work is never a condition; the industry is the workplace's; limits
    for (const extra of [{ recentWorkWithinDays: 30 }, { workCategoryCode: 1 }, { slotinCountMin: 101 }, { slotinCountMin: -1 }, { combine: "XOR" }, { externalMonthsMin: 601 }]) {
      assert.equal((await draft(extra)).status, 400, JSON.stringify(extra));
    }
    assert.equal((await draft({ workStart: String(jobs.time - 10n) })).status, 400);
    assert.equal((await draft({ workEnd: String(jobs.time + 24n * HOUR) })).status, 400);
    assert.equal((await draft({ wage: "0" })).status, 400);
    assert.equal((await draft({}, worker)).status, 403);
    const other = await makeUser(db, "boss2@example.test", "EMPLOYER");
    roles.grant(other.wallet!);
    assert.equal((await draft({}, other)).status, 404); // not their workplace
    const noRole = await makeUser(db, "boss3@example.test", "EMPLOYER");
    const wp3 = await approvedWorkplace(noRole, 1, "1234567891");
    assert.equal((await req("POST", "/postings", { workplaceId: wp3, title: "x", wage: "1", workStart: String(jobs.time + HOUR), workEnd: String(jobs.time + 2n * HOUR), externalMonthsMin: 0 }, noRole)).body.error.code, "EMPLOYER_ROLE_MISSING");
    // drafts are visible to the owner only and not listed
    assert.equal((await req("GET", `/postings/${d.body.posting.id}`, undefined, worker)).status, 404);
    assert.equal((await req("GET", `/postings/${d.body.posting.id}`, undefined, boss)).status, 200);
    assert.deepEqual((await req("GET", "/postings", undefined, worker)).body.postings, []);
  });

  it("activation: own JobCreated of the transaction; batch of several jobs; failures (hash, values, employer, failed / pending tx, already linked)", async () => {
    const p1 = await draft();
    const p2 = await draft({ title: "주말 오전" });
    const batch = jobs.createJobs(boss.wallet!, [p1.body.createJob, p2.body.createJob]);
    const a2 = await req("POST", `/postings/${p2.body.posting.id}/activate`, { txHash: batch.hash }, boss);
    const a1 = await req("POST", `/postings/${p1.body.posting.id}/activate`, { txHash: batch.hash }, boss);
    assert.equal(a1.body.posting.chainJobId, batch.jobIds[0].toString());
    assert.equal(a2.body.posting.chainJobId, batch.jobIds[1].toString());
    assert.equal(a1.body.posting.open, true);
    assert.equal((await req("POST", `/postings/${p1.body.posting.id}/activate`, { txHash: batch.hash }, boss)).body.error.code, "INVALID_STATE");

    const p3 = await draft();
    const c3 = p3.body.createJob;
    const act = (hash: string) => req("POST", `/postings/${p3.body.posting.id}/activate`, { txHash: hash }, boss);
    assert.equal((await act(jobs.createJobs(boss.wallet!, [{ ...c3, termsHash: "0x" + "12".repeat(32) }]).hash)).body.error.code, "JOB_NOT_FOUND");
    // same hash, different values inside the terms
    assert.equal((await act(jobs.createJobs(boss.wallet!, [{ ...c3, wage: "1" }]).hash)).body.error.code, "TERMS_INTEGRITY_FAILED");
    assert.equal((await act(jobs.createJobs(boss.wallet!, [{ ...c3, workCategoryCode: 1 }]).hash)).body.error.code, "TERMS_INTEGRITY_FAILED");
    assert.equal((await act(jobs.createJobs(Wallet.createRandom().address, [c3]).hash)).body.error.code, "TERMS_INTEGRITY_FAILED");
    assert.equal((await act(jobs.createJobs(boss.wallet!, [c3], { status: 0 }).hash)).body.error.code, "TX_FAILED");
    assert.equal((await act(jobs.createJobs(boss.wallet!, [c3], { confirmations: 0 }).hash)).body.error.code, "TX_PENDING");
    assert.equal((await act("0x" + "ef".repeat(32))).body.error.code, "TX_PENDING");
    // the job is no longer FUNDED (offered already)
    const t = jobs.createJobs(boss.wallet!, [c3]);
    jobs.offer(t.jobIds[0], Wallet.createRandom().address);
    assert.equal((await act(t.hash)).body.error.code, "INVALID_STATE");
    assert.equal((await act(jobs.createJobs(boss.wallet!, [c3]).hash)).status, 200);
    // someone else's posting
    const other = await makeUser(db, "boss2@example.test", "EMPLOYER");
    roles.grant(other.wallet!);
    assert.equal((await req("POST", `/postings/${p2.body.posting.id}/activate`, { txHash: batch.hash }, other)).status, 404);
  });

  it("JobCreated events from another contract are ignored", async () => {
    const iface = new Interface(["event JobCreated(uint256 indexed jobId, address indexed employer, uint16 indexed workCategoryCode, uint256 wage, uint64 workStart, uint64 workEnd, bytes32 termsHash)"]);
    const log = iface.encodeEventLog("JobCreated", [1n, boss.wallet!, 3, 5n, 10n, 20n, "0x" + "11".repeat(32)]);
    const foreign = Wallet.createRandom().address;
    const logs = [{ address: foreign, topics: log.topics, data: log.data, index: 0 }, { address: jobs.escrow, topics: log.topics, data: log.data, index: 1 }];
    const decoded = decodeJobsCreated(iface, jobs.escrow, logs);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0].logIndex, 1);
  });

  it("apply: ACTIVE CareerSBT with enough months in the posting's category; revoked, missing, other-category or too few months refused", async () => {
    const p = await active();
    const apply = (u = worker) => req("POST", `/postings/${p.id}/applications`, {}, u);
    assert.equal((await apply()).body.error.message.includes("NO_CREDENTIAL"), true);
    career.setCredential(worker.wallet!, [9, 9, 2, 9, 9]); // category 3 has 2 < 3; other categories do not count
    assert.match((await apply()).body.error.message, /NOT_ENOUGH_MONTHS/);
    career.setCredential(worker.wallet!, [0, 0, 3, 0, 0], 2); // enough months but REVOKED
    const revoked = await apply();
    assert.equal(revoked.body.error.code, "NOT_QUALIFIED");
    assert.match(revoked.body.error.message, /CREDENTIAL_REVOKED/);
    career.setCredential(worker.wallet!, [0, 0, 3, 0, 0], 1);
    const ok = await apply();
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.qualification.verdict, ok.body.qualification.eligible, ok.body.qualification.base, ok.body.qualification.external], ["QUALIFIED", true, { status: "MET", credential: "ACTIVE" }, { status: "MET", required: 3, value: 3 }]);
    assert.equal(ok.body.qualification.slotin.status, "NOT_USED");
    assert.equal((await apply()).body.error.code, "ALREADY_APPLIED");
    assert.equal((await req("POST", `/postings/${p.id}/applications`, {}, boss)).status, 403);
    const mine = await req("GET", "/applications", undefined, worker);
    assert.equal(mine.body.applications[0].posting.id, p.id);
    assert.equal(mine.body.applications[0].offeredToMe, false);
    // after work start: no longer recruiting
    jobs.time += 25n * HOUR;
    const late = await makeUser(db, "late@example.test", "WORKER");
    career.setCredential(late.wallet!, [0, 0, 5, 0, 0]);
    assert.equal((await apply(late)).body.error.code, "INVALID_STATE");
  });

  it("tampered stored terms (hash no longer matches the chain) block applying and hiring", async () => {
    const p = await active();
    career.setCredential(worker.wallet!, [0, 0, 5, 0, 0]);
    const row = await db.jobPosting.findUniqueOrThrow({ where: { id: p.id } });
    await db.jobPosting.update({ where: { id: p.id }, data: { termsJson: row.termsJson.replace("야간 대타", "야간 근무") } });
    assert.equal((await req("POST", `/postings/${p.id}/applications`, {}, worker)).body.error.code, "TERMS_INTEGRITY_FAILED");
    const detail = await req("GET", `/postings/${p.id}`, undefined, worker);
    assert.deepEqual(detail.body.posting.integrity, { ok: false, problems: ["termsHash"] });
    assert.equal(detail.body.posting.open, false);
  });

  it("applicants and the check right before hireWorker: re-verified on-chain (revoked after applying -> refused); applicants only; owner only", async () => {
    const p = await active();
    career.setCredential(worker.wallet!, [0, 0, 4, 0, 0]);
    await req("POST", `/postings/${p.id}/applications`, {}, worker);
    const list = await req("GET", `/postings/${p.id}/applications`, undefined, boss);
    assert.equal(list.body.applications.length, 1);
    assert.equal(list.body.applications[0].qualification.eligible, true);
    assert.equal(list.body.offeredNonApplicant, false);
    const check = (workerId: number, u = boss) => req("POST", `/postings/${p.id}/hire-check`, { workerId }, u);
    const ok = await check(worker.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.hireWorker, { escrow: jobs.escrow, jobId: p.chainJobId, worker: worker.wallet });
    const stranger = await makeUser(db, "x@example.test", "WORKER");
    assert.equal((await check(stranger.id)).body.error.code, "NOT_AN_APPLICANT");
    // revoked after applying: the list shows it (no reason) and hiring is refused
    career.setCredential(worker.wallet!, [0, 0, 4, 0, 0], 2);
    const after = await req("GET", `/postings/${p.id}/applications`, undefined, boss);
    const q = after.body.applications[0].qualification;
    assert.deepEqual([q.verdict, q.eligible, q.reason, q.base, q.external.value], ["NOT_QUALIFIED", false, "CREDENTIAL_REVOKED", { status: "NOT_MET", credential: "REVOKED" }, 4]);
    assert.equal((await check(worker.id)).body.error.code, "NOT_QUALIFIED");
    const other = await makeUser(db, "boss2@example.test", "EMPLOYER");
    roles.grant(other.wallet!);
    assert.equal((await req("GET", `/postings/${p.id}/applications`, undefined, other)).status, 404);
    assert.equal((await check(worker.id, other)).status, 404);
    // an offer to a non-applicant address is flagged
    jobs.offer(BigInt(p.chainJobId), Wallet.createRandom().address);
    assert.equal((await req("GET", `/postings/${p.id}/applications`, undefined, boss)).body.offeredNonApplicant, true);
    assert.equal((await check(worker.id)).body.error.code, "INVALID_STATE"); // OFFERED: not recruiting
  });

  it("lists: active postings with on-chain state; employer sees own drafts too", async () => {
    const p = await active();
    await draft({ title: "초안" });
    const list = await req("GET", "/postings", undefined, worker);
    assert.deepEqual(list.body.postings.map((x: { id: number }) => x.id), [p.id]);
    assert.equal(list.body.postings[0].job.status, "FUNDED");
    assert.equal(list.body.postings[0].integrity.ok, true);
    assert.equal((await req("GET", "/employer/postings", undefined, boss)).body.postings.length, 2);
    assert.equal((await fetch(`${api.base}/postings`)).status, 401);
  });

  it("C: unverifiable is neither 0 nor 'not met' — chain read failure refuses with 503, nothing is stored", async () => {
    const p = await active();
    career.setCredential(worker.wallet!, [0, 0, 5, 0, 0]);
    career.available = false;
    try {
      const r = await req("POST", `/postings/${p.id}/applications`, {}, worker);
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "QUALIFICATION_UNVERIFIABLE");
      assert.equal(await db.application.count({ where: { postingId: p.id } }), 0);
      const e = await req("GET", `/postings/${p.id}/eligibility`, undefined, worker);
      assert.deepEqual([e.body.qualification.verdict, e.body.qualification.base.status, e.body.qualification.external.value], ["UNVERIFIABLE", "UNKNOWN", null]);
    } finally {
      career.available = true;
    }
    assert.equal((await req("POST", `/postings/${p.id}/applications`, {}, worker)).status, 201);
  });

  it("C: the SlotIn condition without a readable history: AND is unverifiable, OR passes on a verified external hit, base always checked", async () => {
    career.setCredential(worker.wallet!, [0, 0, 5, 0, 0]);
    const and = await active({ slotinCountMin: 1, combine: "AND" });
    const r = await req("POST", `/postings/${and.id}/applications`, {}, worker);
    assert.equal(r.body.error.code, "QUALIFICATION_UNVERIFIABLE"); // the history cannot be read here: never treated as 0 trades
    const or = await active({ slotinCountMin: 1, combine: "OR" });
    const ok = await req("POST", `/postings/${or.id}/applications`, {}, worker);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.qualification.external.status, ok.body.qualification.slotin.status], ["MET", "UNKNOWN"]);
    // OR with the external condition unused (0): only the SlotIn condition counts -> unverifiable here
    const onlySlotin = await active({ externalMonthsMin: 0, slotinCountMin: 1, combine: "OR" });
    assert.equal((await req("POST", `/postings/${onlySlotin.id}/applications`, {}, worker)).body.error.code, "QUALIFICATION_UNVERIFIABLE");
    // a revoked credential is refused for certain, whatever the SlotIn condition
    const w2 = await makeUser(db, "w2c@example.test", "WORKER");
    career.setCredential(w2.wallet!, [0, 0, 9, 0, 0], 2);
    const rev = await req("POST", `/postings/${or.id}/applications`, {}, w2);
    assert.deepEqual([rev.status, rev.body.error.code], [409, "NOT_QUALIFIED"]);
    assert.match(rev.body.error.message, /CREDENTIAL_REVOKED/);
    // both conditions 0: the ACTIVE SBT alone
    const none = await active({ externalMonthsMin: 0 });
    const w3 = await makeUser(db, "w3c@example.test", "WORKER");
    career.setCredential(w3.wallet!, [0, 0, 0, 0, 0]);
    assert.equal((await req("POST", `/postings/${none.id}/applications`, {}, w3)).status, 201);
    const w4 = await makeUser(db, "w4c@example.test", "WORKER"); // no credential at all
    assert.match((await req("POST", `/postings/${none.id}/applications`, {}, w4)).body.error.message, /NO_CREDENTIAL/);
  });

  it("C: the DB condition columns are copies of the hashed terms: a changed copy is an integrity error", async () => {
    const p = await active({ externalMonthsMin: 3 });
    career.setCredential(worker.wallet!, [0, 0, 1, 0, 0]);
    await db.jobPosting.update({ where: { id: p.id }, data: { externalMonthsMin: 0 } }); // would let the worker in if trusted
    const r = await req("POST", `/postings/${p.id}/applications`, {}, worker);
    assert.equal(r.body.error.code, "TERMS_INTEGRITY_FAILED");
    const detail = await req("GET", `/postings/${p.id}`, undefined, worker);
    assert.deepEqual(detail.body.posting.integrity, { ok: false, problems: ["externalMonthsMin (DB copy)"] });
    assert.equal(detail.body.posting.conditions.externalMonthsMin, 3); // shown from the hashed terms
  });

  it("C: the eligibility preview reads the worker's credential once for all postings (one block per request)", async () => {
    const ids = [(await active()).id, (await active({ externalMonthsMin: 9 })).id, (await active({ externalMonthsMin: 0 })).id];
    career.setCredential(worker.wallet!, [0, 0, 4, 0, 0]);
    let reads = 0;
    const original = career.tokenOf.bind(career);
    career.tokenOf = async (owner: string) => {
      reads += 1;
      return original(owner);
    };
    try {
      const r = await req("GET", "/postings/eligibility", undefined, worker);
      assert.equal(r.status, 200);
      assert.deepEqual(ids.map((id) => r.body.eligibility[id].verdict), ["QUALIFIED", "NOT_QUALIFIED", "QUALIFIED"]);
      assert.equal(r.body.eligibility[ids[1]].reason, "NOT_ENOUGH_MONTHS");
      assert.equal(reads, 1);
    } finally {
      career.tokenOf = original;
    }
    assert.equal((await req("GET", "/postings/eligibility", undefined, boss)).status, 403);
  });

  it("C: accepting an offer (sponsored acceptHire) needs an ACTIVE CareerSBT now — base eligibility only, unreadable refused", async () => {
    const deps = { db, roles: roles.roles, jobs, career, log: () => {} };
    const asUser = async (u: { id: number }) => db.user.findUniqueOrThrow({ where: { id: u.id } });
    const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);
    assert.equal(await code(checkAccept(deps, await asUser(worker))), "NOT_QUALIFIED"); // no credential
    career.setCredential(worker.wallet!, [0, 0, 0, 0, 0]); // ACTIVE with 0 months: months are not re-judged at acceptance
    assert.equal(await code(checkAccept(deps, await asUser(worker))), "OK");
    career.setCredential(worker.wallet!, [0, 0, 9, 0, 0], 2); // revoked
    assert.equal(await code(checkAccept(deps, await asUser(worker))), "NOT_QUALIFIED");
    career.setCredential(worker.wallet!, [0, 0, 9, 0, 0], 1);
    career.available = false; // the node cannot be read: refused, never assumed
    try {
      assert.equal(await code(checkAccept(deps, await asUser(worker))), "QUALIFICATION_UNVERIFIABLE");
    } finally {
      career.available = true;
    }
  });
});
