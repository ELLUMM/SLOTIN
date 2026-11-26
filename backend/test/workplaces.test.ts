import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { Wallet } from "ethers";
import type { Db } from "../src/db/client.ts";
import { requireApprovedWorkplace } from "../src/modules/workplaces/service.ts";
import { emptyTestDb, type FakeRoles, fakeRoles, localEnv, startTestApi, type TestApi } from "./helpers.ts";
import { BN, doc, makeUser, PDF, PNG, sendForm, storedFiles, type TestUser, workplaceFields } from "./review-helpers.ts";

describe("workplaces: application, review and on-chain role status", () => {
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

  const apply = (user: TestUser, over: Record<string, string> = {}, file = doc()) => sendForm(api, "/workplaces", user, workplaceFields(over), [file]);
  const resubmit = (user: TestUser, workplaceId: number, over: Record<string, string> = {}, file = doc()) => {
    const { businessNumber: _ignored, ...fields } = workplaceFields(over);
    return sendForm(api, `/workplaces/${workplaceId}/submissions`, user, fields, [file]);
  };
  const approve = (submissionId: number, user = admin) => api.request("POST", `/admin/workplace-submissions/${submissionId}/approve`, {}, user.headers);
  const reject = (submissionId: number, reason: unknown = "사업자등록증의 상호가 다릅니다", user = admin) =>
    api.request("POST", `/admin/workplace-submissions/${submissionId}/reject`, { reason }, user.headers);
  const revoke = (workplaceId: number, reason: unknown = "폐업 확인", user = admin) =>
    api.request("POST", `/admin/workplaces/${workplaceId}/revoke`, { reason }, user.headers);

  async function approvedWorkplace(user = boss, over: Record<string, string> = {}) {
    const created = await apply(user, over);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const ok = await approve(created.body.workplace.pending.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    return ok.body;
  }

  it("an EMPLOYER with a linked wallet applies without any on-chain role; the evidence is stored with its SHA-256", async () => {
    const res = await apply(boss);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const w = res.body.workplace;
    assert.equal(w.status, "PENDING");
    assert.equal(w.businessNumber, BN.a);
    assert.equal(w.approved, null);
    assert.equal(w.pending.name, "슬롯인 데모 카페");
    assert.equal(w.pending.workCategoryCode, 1);
    const [ev] = w.pending.evidence;
    assert.equal(ev.mimeType, "application/pdf");
    assert.equal(ev.sizeBytes, PDF.length);
    const { createHash } = await import("node:crypto");
    assert.equal(ev.sha256, createHash("sha256").update(PDF).digest("hex"));
    const files = await storedFiles(api);
    assert.equal(files.evidence.length, 1);
    assert.match(files.evidence[0], /^[0-9a-f]{32}\.pdf$/); // random name; the client name "../../etc/passwd.pdf" is not used
    assert.deepEqual(files.tmp, []);
    const row = await db.evidenceFile.findFirstOrThrow();
    assert.equal(JSON.stringify(row).includes("passwd"), false); // original file name not stored
  });

  it("refuses other roles, accounts without a wallet and bad fields, leaving no file behind", async () => {
    const worker = await makeUser(db, "worker@example.test", "WORKER");
    const noWallet = await makeUser(db, "nowallet@example.test", "EMPLOYER", { wallet: false });
    assert.equal((await apply(worker)).status, 403);
    assert.equal((await apply(noWallet)).body.error.code, "WALLET_REQUIRED");
    assert.equal((await apply(admin)).status, 403);
    for (const over of <Record<string, string>[]>[
      { businessNumber: "123-45-67890" }, // wrong check digit
      { businessNumber: "12345" },
      { name: "가".repeat(101) },
      { name: "   " },
      { address: "a".repeat(201) },
      { workCategoryCode: "6" },
      { workCategoryCode: "0" },
      { workCategoryCode: "1.5" },
    ]) {
      const res = await apply(boss, over);
      assert.equal(res.status, 400, JSON.stringify(over));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
    assert.equal((await apply(boss, { name: "가".repeat(100), address: "a".repeat(200) })).status, 201); // limits are inclusive
    const missing = await sendForm(api, "/workplaces", boss, workplaceFields({ businessNumber: BN.b }), []);
    assert.equal(missing.status, 400);
    const two = await sendForm(api, "/workplaces", boss, workplaceFields({ businessNumber: BN.b }), [doc(), doc()]);
    assert.equal(two.status, 400);
    assert.match(two.body.error.code, /TOO_MANY_FILES|UNEXPECTED_FILE/);
    const json = await api.request("POST", "/workplaces", workplaceFields({ businessNumber: BN.b }), boss.headers);
    assert.equal(json.body.error.code, "MULTIPART_REQUIRED");
    assert.equal((await storedFiles(api)).evidence.length, 1); // only the accepted application
    assert.deepEqual((await storedFiles(api)).tmp, []);
    assert.equal(await db.workplace.count(), 1);
  });

  it("one workplace per account and business number (D3): a second application with the same number is refused", async () => {
    assert.equal((await apply(boss)).status, 201);
    const again = await apply(boss, { name: "다른 이름", businessNumber: "1234567891" });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "WORKPLACE_EXISTS");
    assert.equal(await db.workplace.count(), 1);
    assert.equal((await storedFiles(api)).evidence.length, 1); // the refused request's file was removed
  });

  it("approval needs the admin's linked wallet to be the on-chain admin (D6) and a reachable node", async () => {
    const created = await apply(boss);
    const id = created.body.workplace.pending.id;
    const noWallet = await makeUser(db, "admin2@example.test", "ADMIN", { wallet: false });
    const otherWallet = await makeUser(db, "admin3@example.test", "ADMIN");
    assert.equal((await approve(id, noWallet)).body.error.code, "ADMIN_WALLET_MISMATCH");
    assert.equal((await approve(id, otherWallet)).body.error.code, "ADMIN_WALLET_MISMATCH");
    assert.equal((await reject(id, "x", otherWallet)).body.error.code, "ADMIN_WALLET_MISMATCH");
    assert.equal((await approve(id, boss)).status, 403); // not an admin at all
    chain.available = false;
    assert.equal((await approve(id)).status, 503);
    chain.available = true;
    chain.admin = otherWallet.wallet!; // admin transferred on-chain: the old wallet no longer matches
    assert.equal((await approve(id)).body.error.code, "ADMIN_WALLET_MISMATCH");
    assert.equal((await approve(id, otherWallet)).status, 200);
    assert.equal((await db.workplaceSubmission.findUniqueOrThrow({ where: { id } })).status, "APPROVED");
  });

  it("first approval asks for grantEmployer; further workplaces do not; the role is read, never stored", async () => {
    const first = await approvedWorkplace();
    assert.equal(first.workplace.status, "APPROVED");
    assert.deepEqual(first.employerRole, { userId: boss.id, walletAddress: boss.wallet, approvedWorkplaces: 1, isEmployer: false, action: "GRANT_EMPLOYER" });
    let perms = await api.request("GET", "/admin/employer-permissions", undefined, admin.headers);
    assert.equal(perms.status, 200);
    assert.equal(perms.body.adminWallet.matches, true);
    assert.equal(perms.body.mismatches, 1);
    assert.equal(perms.body.employers[0].action, "GRANT_EMPLOYER");

    chain.grant(boss.wallet!); // the admin sends grantEmployer with their own wallet
    perms = await api.request("GET", "/admin/employer-permissions", undefined, admin.headers);
    assert.equal(perms.body.mismatches, 0);

    const second = await approvedWorkplace(boss, { businessNumber: BN.b, name: "두 번째 매장" });
    assert.equal(second.employerRole.approvedWorkplaces, 2);
    assert.equal(second.employerRole.action, null);
    const list = await api.request("GET", "/workplaces", undefined, boss.headers);
    assert.deepEqual(list.body.workplaces.map((w: { status: string }) => w.status), ["APPROVED", "APPROVED"]);
  });

  it("a business number can be approved for one workplace only, across accounts", async () => {
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    const mine = await apply(boss);
    const theirs = await apply(other); // same number, another account: may apply
    assert.equal(theirs.status, 201);
    assert.equal((await approve(mine.body.workplace.pending.id)).status, 200);
    const second = await approve(theirs.body.workplace.pending.id);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, "BUSINESS_NUMBER_TAKEN");
    // rolled back: still pending, not approved
    assert.equal((await db.workplaceSubmission.findUniqueOrThrow({ where: { id: theirs.body.workplace.pending.id } })).status, "PENDING");
    const third = await makeUser(db, "third@example.test", "EMPLOYER");
    assert.equal((await apply(third)).body.error.code, "BUSINESS_NUMBER_TAKEN");
    assert.equal((await resubmit(other, theirs.body.workplace.id)).body.error.code, "PENDING_EXISTS");
  });

  it("rejection needs a reason (max 500), deletes the evidence original and keeps the history; re-application is allowed", async () => {
    const created = await apply(boss);
    const id = created.body.workplace.pending.id;
    assert.equal((await api.request("POST", `/admin/workplace-submissions/${id}/reject`, {}, admin.headers)).status, 400); // no reason
    for (const bad of [null, "", "   ", "가".repeat(501), 7]) assert.equal((await reject(id, bad)).status, 400, String(bad).slice(0, 5));
    const res = await reject(id, "가".repeat(500));
    assert.equal(res.status, 200);
    const w = res.body.workplace;
    assert.equal(w.status, "REJECTED");
    assert.equal(w.submissions[0].rejectReason, "가".repeat(500));
    const ev = w.submissions[0].evidence[0];
    assert.notEqual(ev.deletedAt, null);
    assert.notEqual(ev.purgedAt, null);
    assert.equal(ev.sha256.length, 64); // hash kept after deletion
    assert.deepEqual((await storedFiles(api)).evidence, []);
    assert.equal((await api.request("GET", `/files/${ev.id}`, undefined, boss.headers)).status, 410);
    assert.equal((await reject(id)).body.error.code, "INVALID_STATE");

    const again = await resubmit(boss, w.id, { name: "정정한 상호" });
    assert.equal(again.status, 201);
    assert.equal(again.body.workplace.status, "PENDING");
    assert.equal(again.body.workplace.submissions.length, 2);
    assert.equal(again.body.workplace.businessNumber, BN.a); // fixed number
  });

  it("re-review (D2): the approved details stay in effect until the new submission is approved; the old one is SUPERSEDED", async () => {
    const first = await approvedWorkplace();
    chain.grant(boss.wallet!);
    const workplaceId = first.workplace.id;
    const oldSubmission = first.workplace.approved.id;
    const oldEvidence = first.workplace.approved.evidence[0].id;

    const change = await resubmit(boss, workplaceId, { name: "새 상호", workCategoryCode: "2" }, doc(PNG));
    assert.equal(change.status, 201);
    assert.equal(change.body.workplace.status, "APPROVED");
    assert.equal(change.body.workplace.approved.name, "슬롯인 데모 카페");
    assert.equal(change.body.workplace.pending.name, "새 상호");
    const bossUser = await db.user.findUniqueOrThrow({ where: { id: boss.id } });
    const during = await requireApprovedWorkplace({ db, roles: chain.roles }, bossUser, workplaceId);
    assert.equal(during.approved.workCategoryCode, 1); // old details in effect during the re-review
    assert.equal((await resubmit(boss, workplaceId)).body.error.code, "PENDING_EXISTS");

    const done = await approve(change.body.workplace.pending.id);
    assert.equal(done.status, 200);
    assert.equal(done.body.workplace.approved.name, "새 상호");
    assert.equal(done.body.workplace.approved.workCategoryCode, 2);
    const old = done.body.workplace.submissions.find((s: { id: number }) => s.id === oldSubmission);
    assert.equal(old.status, "SUPERSEDED");
    assert.notEqual(old.evidence[0].purgedAt, null); // D5: superseded original deleted, history and hash kept
    assert.equal((await api.request("GET", `/files/${oldEvidence}`, undefined, boss.headers)).status, 410);
    const row = await db.workplace.findUniqueOrThrow({ where: { id: workplaceId } });
    assert.equal(row.approvedBusinessNumber, "1234567891");
    assert.equal(done.body.employerRole.action, null);
  });

  it("a rejected re-review leaves the approval untouched", async () => {
    const first = await approvedWorkplace();
    const change = await resubmit(boss, first.workplace.id, { name: "새 상호" });
    const res = await reject(change.body.workplace.pending.id);
    assert.equal(res.body.workplace.status, "APPROVED");
    assert.equal(res.body.workplace.approved.name, "슬롯인 데모 카페");
    assert.equal(res.body.workplace.pending, null);
    assert.equal((await storedFiles(api)).evidence.length, 1); // the approved evidence stays
  });

  it("the owner cancels a pending submission (D4); others cannot", async () => {
    const created = await apply(boss);
    const { id: workplaceId, pending } = created.body.workplace;
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    assert.equal((await api.request("POST", `/workplaces/${workplaceId}/submissions/${pending.id}/cancel`, {}, other.headers)).status, 404);
    const res = await api.request("POST", `/workplaces/${workplaceId}/submissions/${pending.id}/cancel`, {}, boss.headers);
    assert.equal(res.status, 200);
    assert.equal(res.body.workplace.status, "CANCELLED");
    assert.deepEqual((await storedFiles(api)).evidence, []);
    assert.equal((await api.request("POST", `/workplaces/${workplaceId}/submissions/${pending.id}/cancel`, {}, boss.headers)).body.error.code, "INVALID_STATE");
    assert.equal((await approve(pending.id)).body.error.code, "INVALID_STATE");
    assert.equal((await resubmit(boss, workplaceId)).status, 201); // re-application after cancellation
  });

  it("revocation: another approved workplace keeps the role; the last one asks for revokeEmployer; re-application is allowed", async () => {
    const a = await approvedWorkplace();
    const b = await approvedWorkplace(boss, { businessNumber: BN.b });
    chain.grant(boss.wallet!);
    assert.equal((await revoke(a.workplace.id, "")).status, 400);
    const first = await revoke(a.workplace.id);
    assert.equal(first.status, 200);
    assert.equal(first.body.workplace.status, "REVOKED");
    assert.equal(first.body.employerRole.approvedWorkplaces, 1);
    assert.equal(first.body.employerRole.action, null);
    assert.equal((await revoke(a.workplace.id)).body.error.code, "INVALID_STATE");

    const last = await revoke(b.workplace.id);
    assert.equal(last.body.employerRole.approvedWorkplaces, 0);
    assert.equal(last.body.employerRole.action, "REVOKE_EMPLOYER");
    const row = await db.workplace.findUniqueOrThrow({ where: { id: b.workplace.id } });
    assert.equal(row.approvedBusinessNumber, null);
    assert.deepEqual((await storedFiles(api)).evidence, []);
    chain.revoke(boss.wallet!);
    const perms = await api.request("GET", "/admin/employer-permissions", undefined, admin.headers);
    assert.equal(perms.body.mismatches, 0);

    assert.equal((await resubmit(boss, a.workplace.id)).status, 201); // re-application after revocation (new submission)
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    assert.equal((await apply(other, { businessNumber: BN.b })).status, 201); // the revoked number is free again
  });

  it("revoking a workplace under re-review: approved -> REVOKED and pending -> CANCELLED in one step; the owner applies anew", async () => {
    const first = await approvedWorkplace();
    const workplaceId = first.workplace.id;
    const change = await resubmit(boss, workplaceId, { name: "변경 신청" }, doc(PNG));
    const pendingId = change.body.workplace.pending.id;
    const res = await revoke(workplaceId);
    assert.equal(res.status, 200);
    const w = res.body.workplace;
    assert.equal(w.status, "REVOKED");
    assert.equal(w.approved, null);
    assert.equal(w.pending, null);
    const byId = Object.fromEntries(w.submissions.map((s: { id: number; status: string }) => [s.id, s]));
    assert.equal(byId[first.workplace.approved.id].status, "REVOKED");
    assert.equal(byId[pendingId].status, "CANCELLED");
    assert.notEqual(byId[pendingId].cancelledAt, null);
    for (const s of w.submissions) assert.notEqual(s.evidence[0].purgedAt, null); // both originals deleted
    assert.deepEqual((await storedFiles(api)).evidence, []);
    const row = await db.workplace.findUniqueOrThrow({ where: { id: workplaceId } });
    assert.equal(row.approvedSubmissionId, null);
    assert.equal(row.approvedBusinessNumber, null);
    assert.equal((await approve(pendingId)).body.error.code, "INVALID_STATE"); // the cancelled re-review cannot be approved
    const again = await resubmit(boss, workplaceId, { name: "새 신청" });
    assert.equal(again.status, 201);
    assert.equal(again.body.workplace.status, "PENDING");
  });

  it("workplace access for later features: owner, approved, on-chain role (requireApprovedWorkplace)", async () => {
    const created = await apply(boss);
    const workplaceId = created.body.workplace.id;
    const user = await db.user.findUniqueOrThrow({ where: { id: boss.id } });
    const check = (u = user) => requireApprovedWorkplace({ db, roles: chain.roles }, u, workplaceId);
    await assert.rejects(check(), { code: "WORKPLACE_NOT_APPROVED" });
    await approve(created.body.workplace.pending.id);
    await assert.rejects(check(), { code: "EMPLOYER_ROLE_MISSING" }); // DB approved, grant not sent yet
    chain.grant(boss.wallet!);
    assert.equal((await check()).approved.name, "슬롯인 데모 카페");
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    chain.grant(other.wallet!);
    await assert.rejects(check(await db.user.findUniqueOrThrow({ where: { id: other.id } })), { code: "NOT_FOUND" });
    chain.available = false;
    await assert.rejects(check(), { code: "CHAIN_UNAVAILABLE" });
    chain.available = true;
    await revoke(workplaceId);
    await assert.rejects(check(), { code: "WORKPLACE_NOT_APPROVED" });
  });

  it("workplace details: owner and admins only; review queue lists pending submissions with the owner", async () => {
    const created = await apply(boss);
    const id = created.body.workplace.id;
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    assert.equal((await api.request("GET", `/workplaces/${id}`, undefined, other.headers)).status, 404);
    assert.equal((await api.request("GET", `/workplaces/${id}`, undefined, admin.headers)).status, 200);
    assert.equal((await api.request("GET", "/workplaces/abc", undefined, boss.headers)).status, 404);
    const queue = await api.request("GET", "/admin/workplace-submissions", undefined, admin.headers);
    assert.equal(queue.body.submissions.length, 1);
    assert.equal(queue.body.submissions[0].owner.walletAddress, boss.wallet);
    assert.equal(queue.body.submissions[0].isReReview, false);
    assert.equal((await api.request("GET", "/admin/workplace-submissions?status=APPROVED", undefined, admin.headers)).body.submissions.length, 0);
    assert.equal((await api.request("GET", "/admin/workplace-submissions?status=bogus", undefined, admin.headers)).status, 400);
    assert.equal((await api.request("GET", "/admin/workplace-submissions", undefined, boss.headers)).status, 403);
  });

  it("upload requests are limited per user (D13)", async () => {
    await api.close();
    api = await startTestApi(db, { roles: chain.roles, env: localEnv({ UPLOAD_USER_LIMIT: "2" }) });
    assert.equal((await apply(boss)).status, 201);
    assert.equal((await apply(boss, { businessNumber: BN.b })).status, 201);
    const third = await apply(boss, { businessNumber: BN.c });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);
    const other = await makeUser(db, "other@example.test", "EMPLOYER");
    assert.equal((await apply(other, { businessNumber: BN.c })).status, 201); // per user
    api.clock.now += 15 * 60 * 1000 + 1000;
    assert.equal((await resubmit(boss, (await db.workplace.findFirstOrThrow({ where: { ownerId: boss.id } })).id)).status, 409); // limit reset (PENDING_EXISTS, not 429)
  });
});
