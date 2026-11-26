/**
 * Stage 9 concurrency: requests sent at the same time must keep the invariants
 *  - one workplace per (account, business number); one PENDING submission per workplace
 *  - one approved workplace per business number; the approval pointer, SUPERSEDED marking and the number
 *    change together (one transaction)
 *  - files of refused requests are removed; files of committed requests stay
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { Wallet } from "ethers";
import { WindowCounter } from "../src/auth/rate-limit.ts";
import { errorHandler } from "../src/http/errors.ts";
import { workplaceRoutes } from "../src/modules/workplaces/routes.ts";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, type FakeRoles, fakeRoles, startTestApi, type TestApi } from "./helpers.ts";
import { careerFields, doc, makeUser, sendForm, storedFiles, type TestUser, workplaceFields } from "./review-helpers.ts";

const N = 8;
/** fictitious patterned business numbers with valid check digits (not real businesses) */
const NUMBERS = [
  "1111111119", "2222222227", "3333333336", "4444444444", "5555555553", "6666666661", "7777777770", "8888888888",
  "1212121215", "1313131311", "1414141417", "1515151513", "1616161619", "1717171715", "1818181811", "1919191917",
];
const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

describe("stage 9 concurrency", () => {
  let db: Db;
  let api: TestApi;
  let chain: FakeRoles;
  let admin: TestUser;
  let boss: TestUser;
  const adminWallet = Wallet.createRandom().address;

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    chain = fakeRoles(adminWallet);
    api = await startTestApi(db, { roles: chain.roles });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: adminWallet });
    boss = await makeUser(db, "boss@example.test", "EMPLOYER");
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const apply = (user: TestUser, over: Record<string, string> = {}) => sendForm(api, "/workplaces", user, workplaceFields(over), [doc()]);
  const resubmit = (user: TestUser, workplaceId: number) => {
    const { businessNumber: _n, ...fields } = workplaceFields({ name: "변경 신청" });
    return sendForm(api, `/workplaces/${workplaceId}/submissions`, user, fields, [doc()]);
  };
  const approve = (id: number) => api.request("POST", `/admin/workplace-submissions/${id}/approve`, {}, admin.headers);

  /** Invariants that must hold in every state. */
  async function assertConsistent() {
    for (const w of await db.workplace.findMany({ include: { submissions: true } })) {
      const approved = w.submissions.filter((s) => s.status === "APPROVED");
      assert.ok(approved.length <= 1, `workplace ${w.id}: ${approved.length} APPROVED submissions`);
      assert.equal(w.approvedSubmissionId, approved[0]?.id ?? null, `workplace ${w.id}: pointer`);
      assert.equal(w.approvedBusinessNumber, approved.length === 1 ? w.businessNumber : null);
      assert.ok(w.submissions.filter((s) => s.status === "PENDING").length <= 1, `workplace ${w.id}: several PENDING`);
    }
    const files = await storedFiles(api);
    const live = await db.evidenceFile.findMany({ where: { purgedAt: null } });
    assert.deepEqual(files.evidence, live.map((f) => f.storageName).sort(), "files on disk = rows not purged");
    assert.deepEqual(files.tmp, []);
  }

  it(`${N} simultaneous applications with the same number from one account create one workplace`, async () => {
    const rs = await Promise.all(Array.from({ length: N }, () => apply(boss)));
    assert.deepEqual(statuses(rs), [201, ...Array(N - 1).fill(409)]);
    assert.ok(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "WORKPLACE_EXISTS"));
    assert.equal(await db.workplace.count(), 1);
    assert.equal(await db.workplaceSubmission.count(), 1);
    assert.equal(await db.evidenceFile.count(), 1);
    await assertConsistent();
  });

  it(`${N} simultaneous submissions to one workplace leave exactly one PENDING`, async () => {
    const created = await apply(boss);
    await api.request("POST", `/workplaces/${created.body.workplace.id}/submissions/${created.body.workplace.pending.id}/cancel`, {}, boss.headers);
    const rs = await Promise.all(Array.from({ length: N }, () => resubmit(boss, created.body.workplace.id)));
    assert.deepEqual(statuses(rs), [201, ...Array(N - 1).fill(409)]);
    assert.ok(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "PENDING_EXISTS"));
    assert.equal(await db.workplaceSubmission.count({ where: { status: "PENDING" } }), 1);
    await assertConsistent(); // the refused requests' files were removed, the committed one stays
  });

  it("simultaneous approvals of the same business number for different accounts: exactly one wins", async () => {
    const ids: number[] = [];
    for (let i = 0; i < N; i++) {
      const owner = await makeUser(db, `owner${i}@example.test`, "EMPLOYER");
      ids.push((await apply(owner)).body.workplace.pending.id);
    }
    const rs = await Promise.all(ids.map(approve));
    assert.deepEqual(statuses(rs), [200, ...Array(N - 1).fill(409)]);
    assert.ok(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "BUSINESS_NUMBER_TAKEN"));
    assert.equal(await db.workplace.count({ where: { approvedBusinessNumber: { not: null } } }), 1);
    assert.equal(await db.workplaceSubmission.count({ where: { status: "PENDING" } }), N - 1);
    await assertConsistent();
  });

  it("the same submission approved and rejected at once: one decision only", async () => {
    const id = (await apply(boss)).body.workplace.pending.id;
    const rs = await Promise.all([
      ...Array.from({ length: N / 2 }, () => approve(id)),
      ...Array.from({ length: N / 2 }, () => api.request("POST", `/admin/workplace-submissions/${id}/reject`, { reason: "중복" }, admin.headers)),
    ]);
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.error.code === "INVALID_STATE"));
    await assertConsistent();
  });

  it("re-review approval and revocation at the same time end in a consistent state", async (t) => {
    const outcomes = { revokedFirst: 0, approvedThenRevoked: 0, approvedRevokeRefused: 0 };
    for (let round = 0; round < 16; round++) {
      const owner = await makeUser(db, `r${round}@example.test`, "EMPLOYER");
      // fictitious patterned numbers with valid check digits, one per round
      const number = NUMBERS[round];
      const created = await apply(owner, { businessNumber: number });
      assert.equal(created.status, 201);
      await approve(created.body.workplace.pending.id);
      const change = await resubmit(owner, created.body.workplace.id);
      // alternate the start order and add a small random delay so that different interleavings occur
      const later = <T>(f: () => Promise<T>) => new Promise<void>((r) => setTimeout(r, Math.random() * 4)).then(f);
      const doApprove = () => later(() => approve(change.body.workplace.pending.id));
      const doRevoke = () => later(() => api.request("POST", `/admin/workplaces/${created.body.workplace.id}/revoke`, { reason: "철회" }, admin.headers));
      const [a, r] =
        round % 2 === 0
          ? await Promise.all([doApprove(), doRevoke()])
          : await Promise.all([doRevoke(), doApprove()]).then(([rv, ap]) => [ap, rv] as const);
      assert.ok([200, 409].includes(a.status) && [200, 409].includes(r.status), `${a.status} ${r.status}`);
      assert.ok(a.status === 200 || r.status === 200);
      // whichever came first, a successful revocation leaves no approval and no pending submission
      const w = await db.workplace.findUniqueOrThrow({ where: { id: created.body.workplace.id }, include: { submissions: true } });
      if (r.status === 200) {
        assert.equal(w.approvedSubmissionId, null);
        assert.equal(w.submissions.filter((s) => s.status === "PENDING" || s.status === "APPROVED").length, 0);
        assert.equal(w.submissions.filter((s) => s.status === "REVOKED").length, 1);
        if (a.status === 409) {
          assert.equal(w.submissions.find((s) => s.id === change.body.workplace.pending.id)?.status, "CANCELLED");
          outcomes.revokedFirst++;
        } else outcomes.approvedThenRevoked++;
      } else {
        assert.equal(w.approvedSubmissionId, change.body.workplace.pending.id); // re-review approved, revocation refused
        outcomes.approvedRevokeRefused++;
      }
      await assertConsistent();
    }
    t.diagnostic(`outcomes ${JSON.stringify(outcomes)}`);
  });

  it("D9 under concurrency: two new categories at one business number are not both approved without confirmation", async () => {
    const worker = await makeUser(db, "worker@example.test", "WORKER");
    const ids: number[] = [];
    for (const code of ["1", "3", "5"]) {
      ids.push((await sendForm(api, "/careers", worker, careerFields({ workCategoryCode: code }), [doc(undefined, "documents")])).body.career.id);
    }
    const rs = await Promise.all(ids.map((id) => api.request("POST", `/admin/careers/${id}/approve`, {}, admin.headers)));
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.body.error.code === "CATEGORY_CONFIRMATION_REQUIRED"));
    assert.equal(await db.externalCareer.count({ where: { status: "APPROVED" } }), 1);
  });

  it("simultaneous cancel and approve of one career: one outcome, files match the outcome", async () => {
    const worker = await makeUser(db, "worker@example.test", "WORKER");
    for (let round = 0; round < 4; round++) {
      const id = (await sendForm(api, "/careers", worker, careerFields(), [doc(undefined, "documents")])).body.career.id;
      const [c, a] = await Promise.all([
        api.request("POST", `/careers/${id}/cancel`, {}, worker.headers),
        api.request("POST", `/admin/careers/${id}/approve`, {}, admin.headers),
      ]);
      assert.equal([c.status, a.status].filter((s) => s === 200).length, 1, `${c.status} ${a.status}`);
      const row = await db.externalCareer.findUniqueOrThrow({ where: { id }, include: { evidence: true } });
      assert.equal(row.status, c.status === 200 ? "CANCELLED" : "APPROVED");
      assert.equal(row.evidence[0].deletedAt !== null, row.status === "CANCELLED");
    }
    await assertConsistent();
  });

  it("revocation that read the approval before a re-review approval committed is refused (409) without partial changes", async () => {
    const created = await apply(boss);
    await approve(created.body.workplace.pending.id);
    const change = await resubmit(boss, created.body.workplace.id);
    // a second app over the same database whose revocation pauses after reading the approval
    let release!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const app = express();
    app.use(express.json());
    app.use(
      workplaceRoutes({
        db,
        jwtSecret: (await import("./helpers.ts")).TEST_JWT_SECRET,
        now: () => api.clock.now,
        roles: chain.roles,
        store: api.store,
        uploadLimit: new WindowCounter(100, 60_000, () => api.clock.now),
        log: () => {},
        testHooks: {
          beforeRevokeTransaction: async () => {
            reached();
            await gate;
          },
        },
      }),
    );
    app.use(errorHandler(() => {}));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/workplaces/${created.body.workplace.id}/revoke`;
      const revoking = fetch(url, { method: "POST", headers: { ...admin.headers, "content-type": "application/json" }, body: JSON.stringify({ reason: "철회" }) });
      await paused; // the revocation read approvedSubmissionId = the first submission
      assert.equal((await approve(change.body.workplace.pending.id)).status, 200); // re-review approved meanwhile
      release();
      const res = await revoking;
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "INVALID_STATE");
      const w = await db.workplace.findUniqueOrThrow({ where: { id: created.body.workplace.id }, include: { submissions: true } });
      assert.equal(w.approvedSubmissionId, change.body.workplace.pending.id); // nothing of the revocation applied
      assert.equal(w.submissions.filter((s) => s.status === "REVOKED").length, 0);
      await assertConsistent();
    } finally {
      release();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
