import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, startTestApi, type TestApi } from "./helpers.ts";
import { BN, careerFields, JPG, makeUser, PDF, PNG, sendForm, storedFiles, type TestUser } from "./review-helpers.ts";

const docs = (...data: Buffer[]) => data.map((d) => ({ field: "documents", data: d }));

describe("external careers: submission, review and months", () => {
  let db: Db;
  let api: TestApi;
  let admin: TestUser;
  let worker: TestUser;

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    api = await startTestApi(db); // career review needs no chain
    api.clock.now = Date.UTC(2026, 10, 26, 15, 30); // 2026-11-27 00:30 in Korea
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: false, nowMs: api.clock.now });
    worker = await makeUser(db, "worker@example.test", "WORKER", { nowMs: api.clock.now });
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const submit = (over: Record<string, string> = {}, files = docs(PDF), user = worker) => sendForm(api, "/careers", user, careerFields(over), files);
  const act = (id: number, action: "approve" | "reject" | "revoke", body: object = { reason: "증빙과 기간이 다릅니다" }) =>
    api.request("POST", `/admin/careers/${id}/${action}`, body, admin.headers);
  const summary = async () => (await api.request("GET", "/careers/summary", undefined, worker.headers)).body.categories;

  it("a WORKER with a wallet submits 1-5 PDF/JPG/PNG files; APPROVED is an evidence review, not a certification", async () => {
    const res = await submit({}, docs(PDF, PNG, JPG, PDF, PDF));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const c = res.body.career;
    assert.equal(c.status, "PENDING");
    assert.equal(c.businessNumber, BN.b);
    assert.equal(c.startDate, "2025-01-01");
    assert.deepEqual(c.evidence.map((e: { mimeType: string }) => e.mimeType), ["application/pdf", "image/png", "image/jpeg", "application/pdf", "application/pdf"]);
    assert.equal((await storedFiles(api)).evidence.length, 5);
    const ok = await act(c.id, "approve", {});
    assert.equal(ok.status, 200);
    assert.equal(ok.body.career.reviewStatus, "APPROVED");
    const sum = await api.request("GET", "/careers/summary", undefined, worker.headers);
    assert.match(sum.body.basis, /not a certified career/);
    assert.deepEqual(sum.body.categories, [{ workCategoryCode: 3, days: 90, months: 3, workplaces: 1 }]);
  });

  it("refuses other roles, no wallet, bad fields and dates (KST, both ends, end <= today)", async () => {
    const boss = await makeUser(db, "boss@example.test", "EMPLOYER", { nowMs: api.clock.now });
    const noWallet = await makeUser(db, "nw@example.test", "WORKER", { wallet: false, nowMs: api.clock.now });
    assert.equal((await submit({}, docs(PDF), boss)).status, 403);
    assert.equal((await submit({}, docs(PDF), noWallet)).body.error.code, "WALLET_REQUIRED");
    for (const over of <Record<string, string>[]>[
      { businessNumber: "111-11-11110" },
      { workplaceName: "" },
      { workplaceName: "x".repeat(101) },
      { workCategoryCode: "9" },
      { startDate: "2025-02-30" },
      { endDate: "2025/03/31" },
      { startDate: "2025-04-01", endDate: "2025-03-31" },
      { endDate: "2026-11-28" }, // tomorrow in Korea
    ]) {
      const r = await submit(over);
      assert.equal(r.status, 400, JSON.stringify(over));
    }
    assert.equal((await submit({ endDate: "2026-11-27" })).status, 201); // today in Korea (UTC is still 11-26)
    assert.equal((await submit({ startDate: "2025-03-31", endDate: "2025-03-31" })).status, 201); // one day
    assert.equal((await submit({}, [])).status, 400);
    const six = await submit({}, docs(PDF, PDF, PDF, PDF, PDF, PDF));
    assert.equal(six.status, 400);
    assert.match(six.body.error.code, /TOO_MANY_FILES|UNEXPECTED_FILE/);
    assert.equal((await storedFiles(api)).evidence.length, 2);
    assert.deepEqual((await storedFiles(api)).tmp, []);
  });

  it("months: overlaps within the same workplace once, different workplaces summed, per category; only APPROVED", async () => {
    const ids: number[] = [];
    for (const over of <Record<string, string>[]>[
      { businessNumber: BN.b, startDate: "2025-01-01", endDate: "2025-01-30" },
      { businessNumber: BN.b, startDate: "2025-01-16", endDate: "2025-02-14" }, // same workplace, overlaps 15 days
      { businessNumber: BN.c, startDate: "2025-01-01", endDate: "2025-01-30" }, // other workplace, same period
      { businessNumber: BN.a, startDate: "2025-01-01", endDate: "2025-01-30", workCategoryCode: "1" },
    ]) ids.push((await submit(over)).body.career.id);
    const pending = (await submit({ businessNumber: BN.a, startDate: "2024-01-01", endDate: "2024-12-31" })).body.career.id;
    for (const id of ids) assert.equal((await act(id, "approve", {})).status, 200);
    assert.deepEqual(await summary(), [
      { workCategoryCode: 1, days: 30, months: 1, workplaces: 1 },
      { workCategoryCode: 3, days: 45 + 30, months: 2, workplaces: 2 },
    ]);
    assert.equal((await act(ids[2], "revoke", { reason: "사업장 확인 불가" })).status, 200);
    assert.deepEqual((await summary())[1], { workCategoryCode: 3, days: 45, months: 1, workplaces: 1 });
    assert.equal((await act(pending, "reject")).status, 200);
    assert.equal((await summary()).length, 2);
  });

  it("D9: the same business number in another category needs confirmDistinctCategory", async () => {
    const cafe = (await submit({ workCategoryCode: "1" })).body.career.id;
    const store = (await submit({ workCategoryCode: "3", startDate: "2025-04-01", endDate: "2025-04-30" })).body.career.id;
    const sameCategory = (await submit({ workCategoryCode: "1", startDate: "2025-06-01", endDate: "2025-06-30" })).body.career.id;
    assert.equal((await act(cafe, "approve", {})).status, 200);
    const refused = await act(store, "approve", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "CATEGORY_CONFIRMATION_REQUIRED");
    assert.match(refused.body.error.message, new RegExp(`ids ${cafe}`));
    assert.equal((await db.externalCareer.findUniqueOrThrow({ where: { id: store } })).status, "PENDING"); // rolled back
    assert.equal((await act(store, "approve", { confirmDistinctCategory: "yes" })).status, 400);
    assert.equal((await act(store, "approve", { confirmDistinctCategory: true })).status, 200);
    assert.equal((await act(sameCategory, "approve", {})).status, 200); // category already approved there: no confirmation
    const third = (await submit({ workCategoryCode: "5", startDate: "2025-08-01", endDate: "2025-08-31" })).body.career.id;
    assert.equal((await act(third, "approve", {})).body.error.code, "CATEGORY_CONFIRMATION_REQUIRED"); // another new category
    const elsewhere = (await submit({ workCategoryCode: "5", businessNumber: BN.c })).body.career.id;
    assert.equal((await act(elsewhere, "approve", {})).status, 200); // other business number: unaffected
  });

  it("state rules: worker cancels PENDING only; admin approves/rejects PENDING and revokes APPROVED; reasons required", async () => {
    const id = (await submit()).body.career.id;
    const other = await makeUser(db, "other@example.test", "WORKER", { nowMs: api.clock.now });
    assert.equal((await api.request("POST", `/careers/${id}/cancel`, {}, other.headers)).status, 404);
    assert.equal((await act(id, "revoke")).body.error.code, "INVALID_STATE");
    assert.equal((await act(id, "reject", {})).status, 400);
    assert.equal((await act(id, "reject", { reason: "x".repeat(501) })).status, 400);
    const cancelled = await api.request("POST", `/careers/${id}/cancel`, {}, worker.headers);
    assert.equal(cancelled.body.career.status, "CANCELLED");
    assert.notEqual(cancelled.body.career.evidence[0].purgedAt, null);
    assert.equal((await act(id, "approve", {})).body.error.code, "INVALID_STATE");
    assert.equal((await api.request("POST", `/careers/${id}/cancel`, {}, worker.headers)).body.error.code, "INVALID_STATE");

    const id2 = (await submit()).body.career.id; // re-application = new row
    assert.equal((await act(id2, "approve", {})).status, 200);
    assert.equal((await api.request("POST", `/careers/${id2}/cancel`, {}, worker.headers)).body.error.code, "INVALID_STATE");
    const revoked = await act(id2, "revoke", { reason: "잘못 승인됨" });
    assert.equal(revoked.body.career.status, "REVOKED");
    assert.equal(revoked.body.career.revokeReason, "잘못 승인됨");
    assert.notEqual(revoked.body.career.reviewedAt, null); // approval history kept next to the revocation
    assert.deepEqual((await storedFiles(api)).evidence, []);
    assert.equal((await act(99999, "approve", {})).status, 404);
    assert.equal((await api.request("POST", `/admin/careers/${id2}/approve`, {}, worker.headers)).status, 403);
  });

  it("lists: the worker sees own submissions; the admin queue filters by status", async () => {
    await submit();
    const other = await makeUser(db, "other@example.test", "WORKER", { nowMs: api.clock.now });
    await submit({}, docs(PDF), other);
    assert.equal((await api.request("GET", "/careers", undefined, worker.headers)).body.careers.length, 1);
    const queue = await api.request("GET", "/admin/careers", undefined, admin.headers);
    assert.equal(queue.body.careers.length, 2);
    assert.equal(queue.body.careers[0].worker.email, "worker@example.test");
    assert.equal((await api.request("GET", "/admin/careers?status=APPROVED", undefined, admin.headers)).body.careers.length, 0);
  });
});
