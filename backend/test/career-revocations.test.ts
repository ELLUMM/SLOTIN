/**
 * Off-chain revocation reasons (DECISIONS.md §15.14, §16 E1) against the fake CareerSBT: the reason is recorded
 * before the revoke transaction (admin revoke, or the holder's own revokeByHolder), confirmed from the
 * CredentialRevoked event of the expected actor, and readable only by admins and the credential's owner.
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { Wallet } from "ethers";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, startTestApi, type TestApi } from "./helpers.ts";
import { FakeCareerChain, keyRegistration, testCareer, type TestCareer, workerConsent, type WorkerSide, workerSide } from "./career-helpers.ts";
import { BN, doc, makeUser, sendForm, type TestUser } from "./review-helpers.ts";

const ITEMS = { subjectName: "홍길동", items: [{ workplaceName: "가상 편의점", businessNumber: BN.b, workCategoryCode: 3, verifiedMonths: ["2025-08", "2025-09"] }] };

describe("career credential revocation: off-chain reason, confirmation, access", () => {
  let db: Db;
  let api: TestApi;
  let chain: FakeCareerChain;
  let career: TestCareer;
  let admin: TestUser;
  let worker: TestUser;
  let w: WorkerSide;

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    const adminWallet = Wallet.createRandom().address;
    chain = new FakeCareerChain(adminWallet);
    career = testCareer(chain);
    api = await startTestApi(db, { career });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: adminWallet });
    w = await workerSide();
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: w.wallet.address });
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);

  /** review -> key -> prepare -> consent -> tx -> CONFIRMED; returns the issuance id */
  async function issue(months = ITEMS.items[0].verifiedMonths) {
    const id = (await sendForm(api, "/career-applications", worker, {}, [doc()])).body.application.id;
    await req("PUT", `/admin/career-applications/${id}/items`, { ...ITEMS, items: [{ ...ITEMS.items[0], verifiedMonths: months }] }, admin);
    const approved = await req("POST", `/admin/career-applications/${id}/approve`, {}, admin);
    if ((await db.encryptionKey.count()) === 0) await req("PUT", "/encryption-key", await keyRegistration(w, worker.id, chain), worker);
    // with the key already registered the approval prepares the issuance itself
    if (approved.body.issuance === null) {
      const p = await req("POST", "/admin/credentials/issuances", { applicationId: id }, admin);
      assert.equal(p.status, 201, JSON.stringify(p.body));
    }
    const i = (await req("GET", "/credentials/issuances", undefined, worker)).body.issuances.at(-1);
    const c = await workerConsent(w, career.ipfs, chain, i);
    assert.equal((await req("POST", `/credentials/issuances/${i.id}/consent`, c.body, worker)).status, 200);
    const t = (await req("GET", "/admin/credentials/issuances?state=CONSENTED", undefined, admin)).body.issuances.find((x: { id: number }) => x.id === i.id).tx;
    const hash = chain.send({ owner: t.owner, tokenId: BigInt(t.tokenId ?? 0), expectedVersion: t.expectedVersion, jsonHash: t.jsonHash, jsonCid: t.jsonCid, months: BigInt(t.months), deadline: BigInt(t.deadline), signature: t.signature });
    assert.equal((await req("POST", `/admin/credentials/issuances/${i.id}/submitted`, { txHash: hash }, admin)).body.issuance.state, "CONFIRMED");
    return i.id as number;
  }
  const prepare = (body: Record<string, unknown> = {}, user = admin) =>
    req("POST", "/admin/credentials/revocations", { workerId: worker.id, reasonCode: "INVALID_EVIDENCE", reasonDetail: "제출 증빙의 사업장 직인 위조 확인", ...body }, user);

  it("reason recorded off-chain -> revoke(tokenId, expectedVersion) -> CONFIRMED from the event; the chain has no reason", async () => {
    await issue();
    const p = await prepare();
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.deepEqual(p.body.revocation.tx, { function: "revoke", tokenId: "1", expectedVersion: 1 });
    assert.equal(p.body.revocation.state, "PREPARED");
    const hash = chain.sendRevoke(1n, 1);
    const s = await req("POST", `/admin/credentials/revocations/${p.body.revocation.id}/submitted`, { txHash: hash }, admin);
    assert.equal(s.body.revocation.state, "CONFIRMED", JSON.stringify(s.body));
    assert.equal(s.body.revocation.revokedVersion, 2);
    assert.equal((await chain.credentialOf(1n)).status, 2);
    // the on-chain event carries token, version and actor only (no reason)
    assert.deepEqual(Object.keys((await chain.revocations(1n))[0]).sort(), ["actor", "blockNumber", "tokenId", "txHash", "version"]);
    assert.equal(s.body.revocation.initiator, "ADMIN");
    // open issuances / revocations are gone; a new revocation of a REVOKED credential is refused
    assert.equal((await prepare()).status, 409);
  });

  it("access: admins and the owner read the reason; other workers, employers and anonymous users cannot", async () => {
    await issue();
    const p = await prepare({ reasonCode: "OTHER", reasonDetail: "근로자 본인 요청(지갑 탈취 우려)" });
    await req("POST", `/admin/credentials/revocations/${p.body.revocation.id}/submitted`, { txHash: chain.sendRevoke(1n, 1) }, admin);

    const mine = await req("GET", "/credentials/revocations", undefined, worker);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.credential, { tokenId: "1", status: "REVOKED", version: 2 });
    assert.equal(mine.body.reasonRecorded, true);
    assert.equal(mine.body.revocations.length, 1);
    assert.equal(mine.body.revocations[0].reasonCode, "OTHER");
    assert.equal(mine.body.revocations[0].reasonDetail, "근로자 본인 요청(지갑 탈취 우려)");
    assert.deepEqual(mine.body.history.map((h: { version: number; by: string }) => [h.version, h.by]), [[2, "ADMIN"]]);
    assert.equal(mine.body.revocations[0].workerId, undefined); // admin-only fields are not in the worker view

    const other = await makeUser(db, "other@example.test", "WORKER", { wallet: (await workerSide()).wallet.address });
    const theirs = await req("GET", "/credentials/revocations", undefined, other);
    assert.equal(theirs.status, 200);
    assert.deepEqual(theirs.body.revocations, []);
    assert.equal(theirs.body.credential.status, "NONE");
    assert.ok(!JSON.stringify(theirs.body).includes("탈취"));

    const employer = await makeUser(db, "boss@example.test", "EMPLOYER");
    for (const u of [employer]) {
      assert.equal((await req("GET", "/credentials/revocations", undefined, u)).status, 403);
      assert.equal((await req("GET", "/admin/credentials/revocations", undefined, u)).status, 403);
    }
    assert.equal((await req("GET", "/admin/credentials/revocations", undefined, worker)).status, 403);
    assert.equal((await fetch(`${api.base}/credentials/revocations`)).status, 401);
    assert.equal((await fetch(`${api.base}/admin/credentials/revocations`)).status, 401);

    const second = await makeUser(db, "admin2@example.test", "ADMIN", { wallet: false });
    const list = await req("GET", `/admin/credentials/revocations?workerId=${worker.id}`, undefined, second);
    assert.equal(list.body.revocations[0].reasonDetail, "근로자 본인 요청(지갑 탈취 우려)");
  });

  it("validation and roles: reason code and details required; admin wallet must be the CareerSBT owner; only ACTIVE credentials", async () => {
    assert.equal((await prepare()).body.error.code, "INVALID_STATE"); // no credential yet
    await issue();
    assert.equal((await prepare({ reasonCode: "FRAUD" })).status, 400);
    assert.equal((await prepare({ reasonCode: "WORKER_REQUEST" })).status, 400); // the holder's own code
    assert.equal((await prepare({ reasonDetail: "  " })).status, 400);
    assert.equal((await prepare({ reasonDetail: "x".repeat(501) })).status, 400);
    const notOwner = await makeUser(db, "admin3@example.test", "ADMIN");
    assert.equal((await prepare({}, notOwner)).body.error.code, "ADMIN_WALLET_MISMATCH");
    assert.equal((await prepare({ workerId: admin.id })).status, 404);
    const p = await prepare();
    assert.equal(p.status, 201);
    assert.equal((await prepare({ reasonCode: "OTHER" })).body.error.code, "REVOCATION_IN_PROGRESS"); // one open per token
    assert.equal((await req("POST", `/admin/credentials/revocations/${p.body.revocation.id}/cancel`, {}, admin)).body.revocation.state, "CANCELLED");
    assert.equal((await prepare({ reasonCode: "ISSUANCE_ERROR", reasonDetail: "관리자 입력 오류" })).status, 201);
  });

  it("reconciliation: reverted -> PREPARED; pending keeps SUBMITTED; unreported tx found from events; version moved -> STALE", async () => {
    await issue();
    const p = (await prepare()).body.revocation;
    const url = (s: string) => `/admin/credentials/revocations/${p.id}/${s}`;
    // reverted (wrong expected version)
    const bad = chain.sendRevoke(1n, 5);
    const r1 = await req("POST", url("submitted"), { txHash: bad }, admin);
    assert.equal(r1.body.revocation.state, "PREPARED");
    assert.match(r1.body.revocation.note, /reverted/);
    // pending
    const pending = chain.sendRevoke(1n, 1, { pending: true });
    assert.equal((await req("POST", url("submitted"), { txHash: pending }, admin)).body.revocation.state, "SUBMITTED");
    assert.equal((await req("POST", url("reconcile"), {}, admin)).body.revocation.state, "SUBMITTED");
    chain.revealRevoke(pending);
    assert.equal((await req("POST", url("reconcile"), {}, admin)).body.revocation.state, "CONFIRMED");

    // unreported: re-activate (v3), prepare, revoke without reporting
    await issue(["2025-08", "2025-09", "2025-10"]);
    const q = (await prepare({ reasonCode: "OTHER", reasonDetail: "법원 요청" })).body.revocation;
    assert.equal(q.expectedVersion, 3);
    chain.sendRevoke(1n, 3);
    assert.equal((await req("POST", `/admin/credentials/revocations/${q.id}/reconcile`, {}, admin)).body.revocation.state, "CONFIRMED");

    // stale: the credential is updated before the prepared revocation is sent
    await issue(["2025-08"]);
    const s = (await prepare()).body.revocation;
    await issue(["2025-07"]);
    assert.equal((await req("POST", `/admin/credentials/revocations/${s.id}/reconcile`, {}, admin)).body.revocation.state, "STALE");
  });

  it("revoked outside SlotIn's flow (the holder's direct contract call): REVOKED, by the holder, no recorded reason", async () => {
    await issue();
    chain.revoke(w.wallet.address);
    const mine = await req("GET", "/credentials/revocations", undefined, worker);
    assert.equal(mine.body.credential.status, "REVOKED");
    assert.equal(mine.body.reasonRecorded, false);
    assert.deepEqual(mine.body.revocations, []);
    assert.deepEqual(mine.body.history.map((h: { by: string }) => h.by), ["HOLDER"]);
  });

  it("CHECK constraints: one open admin and one open holder revocation per token, codes by initiator, details, version + 1", async () => {
    const ins = (cols: Record<string, unknown>) => {
      const row = { workerId: worker.id, owner: w.wallet.address, tokenId: "1", expectedVersion: 1, revokedVersion: 2, initiator: "ADMIN", reasonCode: "OTHER", reasonDetail: "사유", requestedById: admin.id, state: "PREPARED", activeTokenId: "1", updatedAt: new Date().toISOString(), ...cols };
      const keys = Object.keys(row);
      return db.$executeRawUnsafe(`INSERT INTO "CredentialRevocation" (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`, ...Object.values(row));
    };
    const holder = { initiator: "HOLDER", reasonCode: "WORKER_REQUEST", reasonDetail: null, requestedById: worker.id, activeTokenId: "holder:1" };
    const bad = [
      { activeTokenId: null }, // open without the active key
      { state: "CONFIRMED" }, // closed with the active key
      { activeTokenId: "2" }, // active key of another token
      { activeTokenId: "holder:1" }, // admin record with the holder key
      { ...holder, activeTokenId: "1" }, // holder record with the admin key
      { reasonCode: "FRAUD" },
      { initiator: "WORKER" },
      { ...holder, reasonCode: "OTHER" }, // holder records are WORKER_REQUEST only
      { state: "DONE", activeTokenId: null },
      { reasonDetail: "   " },
      { reasonDetail: null }, // admin details required
      { ...holder, reasonDetail: "  " }, // holder details: null or non-empty
      { revokedVersion: 3 },
      { expectedVersion: 0, revokedVersion: 1 },
    ];
    for (const b of bad) await assert.rejects(ins(b), Error, JSON.stringify(b));
    assert.equal(await ins({}), 1);
    await assert.rejects(ins({}), /UNIQUE/); // a second open admin revocation of token 1
    assert.equal(await ins(holder), 1); // one open holder revocation next to it
    await assert.rejects(ins({ ...holder, reasonDetail: "다시" }), /UNIQUE/);
    assert.equal(await ins({ state: "CANCELLED", activeTokenId: null }), 1);
    assert.equal(await db.credentialRevocation.count(), 3);
  });

  it("holder revocation (E1): no admin approval, optional reason, revokeByHolder through the relay, CONFIRMED by the holder's event", async () => {
    const mine = (body: unknown = {}, u = worker) => req("POST", "/credentials/revocations", body, u);
    assert.equal((await mine()).body.error.code, "INVALID_STATE"); // no credential yet
    await issue();
    assert.equal((await mine({ reasonDetail: "  " })).status, 400);
    assert.equal((await mine({ reasonCode: "OTHER" })).status, 400); // only the optional details
    // without a reason
    const p = await mine();
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.deepEqual([p.body.revocation.initiator, p.body.revocation.reasonCode, p.body.revocation.reasonDetail, p.body.revocation.state], ["HOLDER", "WORKER_REQUEST", null, "PREPARED"]);
    assert.deepEqual(p.body.revocation.tx, { function: "revokeByHolder", tokenId: "1", expectedVersion: 1 });
    assert.equal(p.body.contract, chain.address);
    // asking again before sending replaces the unsent record (now with a reason)
    const p2 = await mine({ reasonDetail: "지갑 탈취가 의심되어 사용을 중지합니다" });
    assert.equal(p2.status, 201);
    assert.equal((await db.credentialRevocation.findUniqueOrThrow({ where: { id: p.body.revocation.id } })).state, "CANCELLED");
    const id = p2.body.revocation.id;
    // other users cannot act on it
    const other = await makeUser(db, "other@example.test", "WORKER", { wallet: (await workerSide()).wallet.address });
    for (const a of ["submitted", "reconcile", "cancel"]) assert.equal((await req("POST", `/credentials/revocations/${id}/${a}`, { txHash: "0x" + "1".repeat(64) }, other)).status, 404);
    assert.equal((await req("POST", `/admin/credentials/revocations/${id}/cancel`, {}, admin)).body.error.code, "INVALID_STATE"); // not the admin's record
    // someone else's revokeByHolder reverts -> back to PREPARED; the holder's own -> CONFIRMED
    const foreign = chain.sendRevoke(1n, 1, { by: "holder", from: other.wallet! });
    assert.equal((await req("POST", `/credentials/revocations/${id}/submitted`, { txHash: foreign }, worker)).body.revocation.state, "PREPARED");
    const hash = chain.sendRevoke(1n, 1, { by: "holder" });
    const s = await req("POST", `/credentials/revocations/${id}/submitted`, { txHash: hash }, worker);
    assert.equal(s.body.revocation.state, "CONFIRMED", JSON.stringify(s.body));
    const view = await req("GET", "/credentials/revocations", undefined, worker);
    assert.deepEqual(view.body.credential, { tokenId: "1", status: "REVOKED", version: 2 });
    assert.equal(view.body.reasonRecorded, true);
    assert.deepEqual(view.body.history.map((h: { by: string }) => h.by), ["HOLDER"]);
    assert.equal(view.body.revocations.at(-1).reasonDetail, "지갑 탈취가 의심되어 사용을 중지합니다");
    // admins see it with the initiator; a REVOKED credential cannot be revoked again
    const list = await req("GET", `/admin/credentials/revocations?workerId=${worker.id}&state=CONFIRMED`, undefined, admin);
    assert.deepEqual(list.body.revocations.map((r: { initiator: string; requestedById: number }) => [r.initiator, r.requestedById]), [["HOLDER", worker.id]]);
    assert.equal((await mine()).body.error.code, "INVALID_STATE");
    // re-activation is the admin's review + the worker's new consent (unchanged)
    await issue(["2025-08", "2025-09", "2025-10"]);
    assert.equal((await chain.credentialOf(1n)).status, 1);
    // cancel an unsent record
    const c = (await mine()).body.revocation;
    assert.equal((await req("POST", `/credentials/revocations/${c.id}/cancel`, {}, worker)).body.revocation.state, "CANCELLED");
    assert.equal((await req("POST", `/credentials/revocations/${c.id}/cancel`, {}, worker)).body.error.code, "INVALID_STATE");
  });

  it("admin and holder revocations of the same version: the chain decides; the other one becomes STALE, never confirmed by the wrong event", async () => {
    await issue();
    const a = (await prepare()).body.revocation;
    const h = (await req("POST", "/credentials/revocations", {}, worker)).body.revocation;
    // the holder revokes first; the admin's record must not be confirmed by the holder's event
    const hash = chain.sendRevoke(1n, 1, { by: "holder" });
    assert.equal((await req("POST", `/admin/credentials/revocations/${a.id}/reconcile`, {}, admin)).body.revocation.state, "STALE");
    assert.equal((await req("POST", `/credentials/revocations/${h.id}/reconcile`, {}, worker)).body.revocation.state, "CONFIRMED");
    assert.equal((await db.credentialRevocation.findUniqueOrThrow({ where: { id: h.id } })).txHash, hash);
    // reported with the holder's hash, the admin's record is not confirmed either
    await issue(["2025-08", "2025-09", "2025-10"]); // v3 ACTIVE
    const a2 = (await prepare()).body.revocation;
    const h2 = (await req("POST", "/credentials/revocations", {}, worker)).body.revocation;
    chain.sendRevoke(1n, 3); // the admin's revoke
    assert.equal((await req("POST", `/credentials/revocations/${h2.id}/reconcile`, {}, worker)).body.revocation.state, "STALE");
    assert.equal((await req("POST", `/admin/credentials/revocations/${a2.id}/reconcile`, {}, admin)).body.revocation.state, "CONFIRMED");
  });

  it("admin target selection: workers with a wallet and their on-chain CareerSBT state", async () => {
    await issue();
    const noToken = await makeUser(db, "new@example.test", "WORKER", { wallet: (await workerSide()).wallet.address });
    await makeUser(db, "nowallet@example.test", "WORKER", { wallet: false });
    const h = await req("GET", "/admin/credentials/holders", undefined, admin);
    assert.deepEqual(h.body.holders.map((x: { workerId: number; status: string; tokenId: string | null }) => [x.workerId, x.status, x.tokenId]), [[worker.id, "ACTIVE", "1"], [noToken.id, "NONE", null]]);
    assert.equal((await req("GET", "/admin/credentials/holders", undefined, worker)).status, 403);
  });
});
