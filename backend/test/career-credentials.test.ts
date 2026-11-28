/**
 * Career credential MVP (DECISIONS.md §15) against a fake CareerSBT with the contract's rules: applications,
 * admin review, key registration, preparation (encryption + IPFS), consent with decryption proofs,
 * confirmation and purge, and the reconciler's safety rules (pending / unreported / reverted transactions,
 * expiry, stale versions, previous-version unpinning, retention of unissued approvals).
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { Wallet } from "ethers";
import type { Db } from "../src/db/client.ts";
import { reconcileAll } from "../src/modules/credentials/service.ts";
import { issueToken } from "../src/auth/jwt.ts";
import { bearer, emptyTestDb, type Json, startTestApi, TEST_JWT_SECRET, type TestApi } from "./helpers.ts";
import { FakeCareerChain, keyRegistration, testCareer, type TestCareer, workerConsent, type WorkerSide, workerSide } from "./career-helpers.ts";
import { BN, doc, makeUser, PDF, sendForm, storedFiles, type TestUser } from "./review-helpers.ts";

const ITEMS = {
  subjectName: "홍길동",
  items: [
    { workplaceName: "가상 편의점 데모점", businessNumber: BN.b, workCategoryCode: 3, jobTitle: "판매 종사자", verifiedMonths: ["2025-09", "2025-08"] },
    { workplaceName: "가상 카페", workCategoryCode: "1", verifiedMonths: ["2024-03"] },
  ],
};

describe("career credential: applications, issuance and reconciliation (fake CareerSBT)", () => {
  let db: Db;
  let api: TestApi;
  let chain: FakeCareerChain;
  let career: TestCareer;
  let admin: TestUser;
  let worker: TestUser;
  let w: WorkerSide;

  async function setup(over: Partial<TestCareer> = {}) {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    const adminWallet = Wallet.createRandom().address;
    chain = new FakeCareerChain(adminWallet);
    career = testCareer(chain, over);
    api = await startTestApi(db, { career });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: adminWallet });
    w = await workerSide();
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: w.wallet.address });
  }
  beforeEach(() => setup());
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);
  const apply = (user = worker) => sendForm(api, "/career-applications", user, {}, [doc()]);
  /** issuances prepared by the approval itself (worker key already registered), handed out once by prepare() */
  const autoPrepared = new Map<number, Json>();
  const reviewed = async (user = worker, items: unknown = ITEMS) => {
    const id = (await apply(user)).body.application.id as number;
    assert.equal((await req("PUT", `/admin/career-applications/${id}/items`, items, admin)).status, 200);
    const a = await req("POST", `/admin/career-applications/${id}/approve`, {}, admin);
    assert.equal(a.status, 200);
    if (a.body.issuance) autoPrepared.set(id, a.body.issuance);
    return id;
  };
  const registerKey = async (user = worker, side = w) => req("PUT", "/encryption-key", await keyRegistration(side, user.id, chain), user);
  /** the issuance of an approved application: the one the approval prepared, else POST /admin/credentials/issuances */
  const prepare = async (applicationId: number) => {
    const auto = autoPrepared.get(applicationId);
    if (auto !== undefined) {
      autoPrepared.delete(applicationId);
      return { status: 201, body: { issuance: auto } } as Awaited<ReturnType<typeof req>>;
    }
    return req("POST", "/admin/credentials/issuances", { applicationId }, admin);
  };
  const mine = async (user = worker) => (await req("GET", "/credentials/issuances", undefined, user)).body.issuances.at(-1);
  const consent = async (user = worker, side = w) => {
    const i = await mine(user);
    const c = await workerConsent(side, career.ipfs, chain, i);
    const r = await req("POST", `/credentials/issuances/${i.id}/consent`, c.body, user);
    return { r, c, i };
  };
  const txOf = async (id: number) => (await req("GET", "/admin/credentials/issuances?state=ALL", undefined, admin)).body.issuances.find((x: { id: number }) => x.id === id).tx;
  const sendTx = async (id: number, over: Record<string, unknown> = {}, opts: { pending?: boolean } = {}) => {
    const t = await txOf(id);
    return chain.send(
      { owner: t.owner, tokenId: BigInt(t.tokenId ?? 0), expectedVersion: t.expectedVersion, jsonHash: t.jsonHash, jsonCid: t.jsonCid, months: BigInt(t.months), deadline: BigInt(t.deadline), signature: t.signature, ...over },
      opts,
    );
  };
  const submitted = (id: number, txHash: string) => req("POST", `/admin/credentials/issuances/${id}/submitted`, { txHash }, admin);
  const reconcile = (id: number) => req("POST", `/admin/credentials/issuances/${id}/reconcile`, {}, admin);
  /** issue + consent + send + submitted for a fresh worker credential; returns the issuance id */
  async function issueAll(user = worker, side = w) {
    const appId = await reviewed(user);
    if ((await db.encryptionKey.count({ where: { userId: user.id } })) === 0) assert.equal((await registerKey(user, side)).status, 200);
    const p = await prepare(appId);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    const { r } = await consent(user, side);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = await submitted(p.body.issuance.id, await sendTx(p.body.issuance.id));
    assert.equal(s.body.issuance.state, "CONFIRMED", JSON.stringify(s.body));
    return p.body.issuance.id as number;
  }

  describe("approval prepares the issuance (2026-11-29)", () => {
    const approveWith = async (user = worker, by = admin) => {
      const id = (await apply(user)).body.application.id as number;
      assert.equal((await req("PUT", `/admin/career-applications/${id}/items`, ITEMS, admin)).status, 200);
      return { id, r: await req("POST", `/admin/career-applications/${id}/approve`, {}, by) };
    };

    it("key registered: one approval -> APPROVED + PREPARED issuance the worker can consent to; a second preparation is refused", async () => {
      assert.equal((await registerKey()).status, 200);
      const { id, r } = await approveWith();
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.application.status, "APPROVED");
      assert.deepEqual(r.body.preparation, { prepared: true });
      assert.equal(r.body.issuance.state, "PREPARED");
      assert.equal(r.body.issuance.applicationId, id);
      assert.equal(await db.credentialIssuance.count(), 1);
      // same issuance the manual preparation would have built: the worker sees it and can consent
      const view = await mine();
      assert.equal(view.id, r.body.issuance.id);
      assert.equal(view.state, "PREPARED");
      assert.equal((await consent()).r.status, 200);
      // the separate preparation keeps its checks (no duplicate issuance, no extra uploads)
      const before = career.ipfs.objects.size;
      assert.equal((await req("POST", "/admin/credentials/issuances", { applicationId: id }, admin)).body.error.code, "ISSUANCE_IN_PROGRESS");
      assert.equal(career.ipfs.objects.size, before);
      assert.equal(await db.credentialIssuance.count(), 1);
    });

    it("no encryption key: approval kept, ENCRYPTION_KEY_REQUIRED reported, nothing uploaded; retry after registration works", async () => {
      const before = career.ipfs.objects.size;
      const { id, r } = await approveWith();
      assert.equal(r.status, 200);
      assert.equal(r.body.application.status, "APPROVED");
      assert.equal(r.body.issuance, null);
      assert.equal(r.body.preparation.prepared, false);
      assert.equal(r.body.preparation.code, "ENCRYPTION_KEY_REQUIRED");
      assert.equal(await db.credentialIssuance.count(), 0);
      assert.equal(career.ipfs.objects.size, before);
      assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id } })).status, "APPROVED");
      assert.equal((await registerKey()).status, 200);
      const retry = await req("POST", "/admin/credentials/issuances", { applicationId: id }, admin);
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
      assert.equal(retry.body.issuance.state, "PREPARED");
    });

    it("admin wallet is not the CareerSBT owner: approval kept, ADMIN_WALLET_MISMATCH reported, no issuance", async () => {
      assert.equal((await registerKey()).status, 200);
      const otherAdmin = await makeUser(db, "admin2@example.test", "ADMIN", { wallet: Wallet.createRandom().address });
      const { r } = await approveWith(worker, otherAdmin);
      assert.equal(r.status, 200);
      assert.equal(r.body.application.status, "APPROVED");
      assert.equal(r.body.preparation.code, "ADMIN_WALLET_MISMATCH");
      assert.equal(await db.credentialIssuance.count(), 0);
    });

    it("IPFS failure: approval kept, generic PREPARATION_FAILED (no service details), no issuance; retry succeeds", async () => {
      assert.equal((await registerKey()).status, 200);
      const put = career.ipfs.put.bind(career.ipfs);
      career.ipfs.put = async () => {
        throw new Error("upstream https://ipfs.example.invalid refused (secret-looking detail)");
      };
      const { id, r } = await approveWith();
      career.ipfs.put = put;
      assert.equal(r.status, 200);
      assert.equal(r.body.application.status, "APPROVED");
      assert.deepEqual(r.body.preparation, { prepared: false, code: "PREPARATION_FAILED", message: "Preparing the issuance failed; try again" });
      assert.doesNotMatch(JSON.stringify(r.body), /ipfs\.example|secret/);
      assert.equal(await db.credentialIssuance.count(), 0);
      const retry = await req("POST", "/admin/credentials/issuances", { applicationId: id }, admin);
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
    });

    it("simultaneous approvals of one application: one approval, at most one issuance, refused uploads unpinned", async () => {
      assert.equal((await registerKey()).status, 200);
      const id = (await apply()).body.application.id as number;
      await req("PUT", `/admin/career-applications/${id}/items`, ITEMS, admin);
      const before = career.ipfs.objects.size;
      const rs = await Promise.all(Array.from({ length: 4 }, () => req("POST", `/admin/career-applications/${id}/approve`, {}, admin)));
      assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.status)));
      assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.body.error.code === "INVALID_STATE"));
      assert.equal(await db.credentialIssuance.count(), 1);
      assert.equal(career.ipfs.objects.size, before + 2);
    });

    it("an approval left without an issuance (e.g. the server stopped after approving) is prepared by the retry endpoint", async () => {
      const { id } = await approveWith(); // no key: approval only, like an interrupted preparation
      assert.equal(await db.credentialIssuance.count(), 0);
      assert.equal((await registerKey()).status, 200);
      const [a, b] = await Promise.all([
        req("POST", "/admin/credentials/issuances", { applicationId: id }, admin),
        req("POST", "/admin/credentials/issuances", { applicationId: id }, admin),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [201, 409]);
      assert.equal(await db.credentialIssuance.count(), 1);
    });
  });

  describe("unused uploads of a failed preparation are unpinned (2026-11-29)", () => {
    /** the 1st upload (PDF) succeeds, the 2nd (JSON) throws; returns the CIDs that were stored and a restore */
    function failJsonUpload(unpinFails = false) {
      const put = career.ipfs.put.bind(career.ipfs);
      const unpin = career.ipfs.unpin.bind(career.ipfs);
      const stored: string[] = [];
      let n = 0;
      career.ipfs.put = async (bytes: Uint8Array) => {
        if (++n === 2) throw new Error("JSON upload refused by the IPFS service");
        const cid = await put(bytes);
        stored.push(cid);
        return cid;
      };
      if (unpinFails)
        career.ipfs.unpin = async () => {
          throw new Error("unpin refused: HTTP 503");
        };
      return {
        stored,
        restore: () => {
          career.ipfs.put = put;
          career.ipfs.unpin = unpin;
        },
      };
    }
    const approvedWithoutIssuance = async () => {
      const id = await reviewed(); // no key yet: approval only
      assert.equal((await registerKey()).status, 200);
      return id;
    };

    it("reproduction: PDF uploaded, JSON upload fails -> no issuance, the PDF object is unpinned, retry builds a complete issuance", async () => {
      const id = await approvedWithoutIssuance();
      const before = career.ipfs.objects.size;
      const f = failJsonUpload();
      const r = await prepare(id);
      f.restore();
      assert.equal(r.status, 500); // unexpected error: generic response
      assert.doesNotMatch(JSON.stringify(r.body), /IPFS service/);
      assert.equal(f.stored.length, 1); // the PDF was uploaded
      assert.equal(await career.ipfs.get(f.stored[0]), null);
      assert.ok(career.ipfs.unpinned.has(f.stored[0]));
      assert.equal(career.ipfs.objects.size, before);
      assert.equal(await db.credentialIssuance.count(), 0);
      assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id } })).status, "APPROVED");
      // retry: new objects, both referenced by the issuance and readable
      const retry = await prepare(id);
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
      assert.ok(await career.ipfs.get(retry.body.issuance.pdfCid));
      assert.ok(await career.ipfs.get(retry.body.issuance.jsonCid));
      assert.notEqual(retry.body.issuance.pdfCid, f.stored[0]);
      assert.equal(career.ipfs.objects.size, before + 2);
      assert.equal((await consent()).r.status, 200);
    });

    it("the same failure during approval: approval kept, PREPARATION_FAILED, the PDF object unpinned", async () => {
      assert.equal((await registerKey()).status, 200);
      const before = career.ipfs.objects.size;
      const f = failJsonUpload();
      const id = (await apply()).body.application.id as number;
      await req("PUT", `/admin/career-applications/${id}/items`, ITEMS, admin);
      const r = await req("POST", `/admin/career-applications/${id}/approve`, {}, admin);
      f.restore();
      assert.equal(r.body.application.status, "APPROVED");
      assert.equal(r.body.preparation.code, "PREPARATION_FAILED");
      assert.equal(career.ipfs.objects.size, before);
      assert.ok(career.ipfs.unpinned.has(f.stored[0]));
      assert.equal(await db.credentialIssuance.count(), 0);
    });

    it("unpin itself fails: the original error is reported, the CID is logged (no plaintext), the retry still works", async () => {
      const logs: { m: string; d: Json }[] = [];
      await api.close();
      api = await startTestApi(db, { career, log: (m, d) => logs.push({ m, d }) });
      const id = await approvedWithoutIssuance();
      const f = failJsonUpload(true);
      const r = await prepare(id);
      f.restore();
      assert.equal(r.status, 500);
      const entry = logs.find((l) => l.m.startsWith("unpinning an unused preparation upload failed"));
      assert.ok(entry, JSON.stringify(logs.map((l) => l.m)));
      assert.equal(entry.d.cid, f.stored[0]);
      assert.equal(entry.d.applicationId, id);
      assert.doesNotMatch(JSON.stringify(entry.d), /홍길동|%PDF/);
      assert.equal(await db.credentialIssuance.count(), 0);
      const retry = await prepare(id);
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
    });

    it("an object referenced by another issuance is never unpinned by a failed attempt", async () => {
      // worker A holds a valid PREPARED issuance
      assert.equal((await registerKey()).status, 200);
      const aApp = await reviewed();
      const a = (await prepare(aApp)).body.issuance;
      // worker B's attempt: its first upload yields A's PDF CID (content addressing), the JSON upload fails
      const w2 = await workerSide();
      const worker2 = await makeUser(db, "worker2@example.test", "WORKER", { wallet: w2.wallet.address });
      const bApp = await reviewed(worker2); // approved before the key: no preparation yet
      assert.equal((await registerKey(worker2, w2)).status, 200);
      const put = career.ipfs.put.bind(career.ipfs);
      let n = 0;
      career.ipfs.put = async (bytes: Uint8Array) => {
        n++;
        if (n === 1) return a.pdfCid;
        if (n === 2) throw new Error("JSON upload refused");
        return put(bytes);
      };
      const r = await prepare(bApp);
      career.ipfs.put = put;
      assert.equal(r.status, 500);
      assert.ok(await career.ipfs.get(a.pdfCid)); // kept: referenced by A's issuance
      assert.ok(await career.ipfs.get(a.jsonCid));
      assert.ok(!career.ipfs.unpinned.has(a.pdfCid));
    });

    it("simultaneous preparations: the winner's objects stay, only the losers' uploads are unpinned", async () => {
      const id = await approvedWithoutIssuance();
      const before = career.ipfs.objects.size;
      const ps = await Promise.all(Array.from({ length: 4 }, () => req("POST", "/admin/credentials/issuances", { applicationId: id }, admin)));
      const won = ps.filter((p) => p.status === 201);
      assert.equal(won.length, 1, JSON.stringify(ps.map((p) => p.status)));
      const i = won[0].body.issuance;
      assert.ok(await career.ipfs.get(i.pdfCid));
      assert.ok(await career.ipfs.get(i.jsonCid));
      assert.equal(career.ipfs.objects.size, before + 2);
      assert.equal((await consent()).r.status, 200);
    });
  });

  it("happy path: review -> key -> prepare (encrypted IPFS objects) -> consent with proofs -> tx -> CONFIRMED and purge", async () => {
    const appId = await reviewed();
    assert.equal((await prepare(appId)).body.error.code, "ENCRYPTION_KEY_REQUIRED");
    assert.equal((await registerKey()).status, 200);
    const outsiderAdmin = await makeUser(db, "admin2@example.test", "ADMIN");
    assert.equal((await req("POST", "/admin/credentials/issuances", { applicationId: appId }, outsiderAdmin)).body.error.code, "ADMIN_WALLET_MISMATCH");

    const p = await prepare(appId);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    const id = p.body.issuance.id;
    assert.equal(p.body.issuance.kind, "ISSUE");
    assert.deepEqual(p.body.issuance.months.byCategory, [1, 0, 2, 0, 0]);
    const view = await mine();
    assert.equal(view.jsonHash, null); // withheld from the worker until consent
    assert.match(view.proofNonce, /^0x[0-9a-f]{64}$/);
    assert.equal((await txOf(id)), null);

    // what the worker decrypts is the reviewed credential bound to this chain, contract, wallet and PDF
    const c = await workerConsent(w, career.ipfs, chain, view);
    assert.equal(c.doc.owner, w.wallet.address.toLowerCase());
    assert.equal(c.doc.contract, chain.address.toLowerCase());
    assert.equal(c.doc.version, "1");
    assert.equal(c.doc.subjectName, "홍길동");
    assert.deepEqual(c.doc.summary, { "1": "1", "2": "0", "3": "2", "4": "0", "5": "0" });
    assert.equal(c.doc.careers["1"].verifiedMonths, "2025-08,2025-09");
    assert.equal(c.doc.evidence.cid, view.pdfCid);
    assert.deepEqual(Buffer.from(c.pdf), PDF);
    // the IPFS objects contain no plaintext
    for (const cid of [view.jsonCid, view.pdfCid]) {
      const bytes = Buffer.from((await career.ipfs.get(cid))!);
      for (const s of ["홍길동", "slotin-career", "%PDF"]) assert.equal(bytes.indexOf(Buffer.from(s)), -1, `${cid} ${s}`);
    }

    // consent refusals: wrong JSON hash, wrong PDF proof, someone else's signature
    const url = `/credentials/issuances/${id}/consent`;
    assert.equal((await req("POST", url, { ...c.body, jsonHash: "0x" + "ab".repeat(32) }, worker)).body.error.code, "DECRYPTION_CHECK_FAILED");
    assert.equal((await req("POST", url, { ...c.body, pdfProof: "0x" + "cd".repeat(32) }, worker)).body.error.code, "DECRYPTION_CHECK_FAILED");
    const stranger = await workerSide();
    const forged = await workerConsent({ ...w, wallet: stranger.wallet }, career.ipfs, chain, view);
    assert.equal((await req("POST", url, forged.body, worker)).body.error.code, "INVALID_CONSENT_SIGNATURE");
    const other = await makeUser(db, "other@example.test", "WORKER");
    assert.equal((await req("POST", url, c.body, other)).status, 404);
    const ok = await req("POST", url, c.body, worker);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.issuance.state, "CONSENTED");
    assert.equal(ok.body.issuance.jsonHash, c.body.jsonHash);
    assert.equal((await req("POST", url, c.body, worker)).status, 409);

    // nothing is deleted before the confirmation
    assert.equal((await storedFiles(api)).evidence.length, 1);
    const s = await submitted(id, await sendTx(id));
    assert.equal(s.body.issuance.state, "CONFIRMED");
    assert.equal(s.body.issuance.tokenId, "1");
    assert.equal((await chain.credentialOf(1n)).jsonHash, c.body.jsonHash);

    // purge: original PDF, careers, subject name, plaintext JSON; audit fields stay; IPFS objects stay pinned
    const appRow = await db.careerApplication.findUniqueOrThrow({ where: { id: appId }, include: { items: true, evidence: true } });
    assert.equal(appRow.subjectName, null);
    assert.equal(appRow.items.length, 0);
    assert.notEqual(appRow.purgedAt, null);
    assert.notEqual(appRow.evidence[0].purgedAt, null);
    assert.equal(appRow.evidence[0].sha256.length, 64);
    assert.deepEqual((await storedFiles(api)).evidence, []);
    const iss = await db.credentialIssuance.findUniqueOrThrow({ where: { id } });
    assert.deepEqual([iss.jsonPlain, iss.proofNonce, iss.months], [null, null, null]);
    assert.equal(iss.jsonHash, c.body.jsonHash);
    assert.notEqual(iss.txHash, null);
    assert.ok(await career.ipfs.get(view.jsonCid));
    const gw = await fetch(`${api.base}/ipfs/${view.jsonCid}`);
    assert.equal(gw.status, 200);
    assert.deepEqual(new Uint8Array(await gw.arrayBuffer()), await career.ipfs.get(view.jsonCid));
    assert.equal((await fetch(`${api.base}/ipfs/bafkreinotthere${"a".repeat(30)}`)).status, 404);
    assert.equal((await fetch(`${api.base}/ipfs/..%2Fx`)).status, 404);
  });

  it("an unreported transaction (e.g. the backend restarted) is found by the reconciler and confirmed", async () => {
    const appId = await reviewed();
    await registerKey();
    const id = (await prepare(appId)).body.issuance.id;
    await consent();
    await sendTx(id); // the admin never reported the hash
    assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
    const r = await reconcile(id);
    assert.equal(r.body.issuance.state, "CONFIRMED");
    assert.notEqual(r.body.issuance.txHash, null);
    assert.notEqual((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
  });

  it("a pending transaction keeps SUBMITTED and deletes nothing; confirmations are waited for", async () => {
    await setup({ confirmations: 2 });
    const appId = await reviewed();
    await registerKey();
    const id = (await prepare(appId)).body.issuance.id;
    await consent();
    const hash = await sendTx(id, {}, { pending: true });
    assert.equal((await submitted(id, hash)).body.issuance.state, "SUBMITTED");
    assert.equal((await reconcile(id)).body.issuance.state, "SUBMITTED");
    chain.reveal(hash, await chain.registrations(w.wallet.address)); // mined, 1 confirmation
    assert.equal((await reconcile(id)).body.issuance.state, "SUBMITTED");
    assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
    assert.equal((await storedFiles(api)).evidence.length, 1);
    chain.mine();
    assert.equal((await reconcile(id)).body.issuance.state, "CONFIRMED");
  });

  it("a reverted transaction returns to CONSENTED (no re-send, nothing deleted); the admin can submit again", async () => {
    const appId = await reviewed();
    await registerKey();
    const id = (await prepare(appId)).body.issuance.id;
    await consent();
    const reverted = await sendTx(id, { expectedVersion: 5 });
    const r = await submitted(id, reverted);
    assert.equal(r.body.issuance.state, "CONSENTED");
    assert.match(r.body.issuance.note, /reverted/);
    assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
    assert.equal((await submitted(id, await sendTx(id))).body.issuance.state, "CONFIRMED");
  });

  it("expiry: the deadline passes without registration -> EXPIRED, IPFS objects unpinned, data kept; prepare again works", async () => {
    const appId = await reviewed();
    await registerKey();
    const first = (await prepare(appId)).body.issuance;
    assert.equal((await prepare(appId)).body.error.code, "ISSUANCE_IN_PROGRESS");
    chain.time = BigInt(first.deadline) + 1n;
    const r = await reconcile(first.id);
    assert.equal(r.body.issuance.state, "EXPIRED");
    assert.equal(await career.ipfs.get(first.jsonCid), null);
    assert.equal(await career.ipfs.get(first.pdfCid), null);
    assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
    const second = await prepare(appId);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.issuance.jsonCid, first.jsonCid);
  });

  it("update, stale and re-activation: revoked on-chain before consent -> STALE; new preparation re-activates; previous version unpinned", async () => {
    const firstId = await issueAll();
    const first = await db.credentialIssuance.findUniqueOrThrow({ where: { id: firstId } });
    // update application -> UPDATE built on version 1
    const app2 = await reviewed(worker, { ...ITEMS, items: [...ITEMS.items, { workplaceName: "가상 음식점", workCategoryCode: 2, verifiedMonths: ["2026-01", "2026-02"] }] });
    const p2 = (await prepare(app2)).body.issuance;
    assert.deepEqual([p2.kind, p2.baseVersion, p2.targetVersion, p2.tokenId], ["UPDATE", 1, 2, "1"]);
    chain.revoke(w.wallet.address); // admin revokes: version 2, consent nonce + 1
    const { r } = await consent();
    assert.equal(r.body.error.code, "ISSUANCE_STALE");
    const stale = await db.credentialIssuance.findUniqueOrThrow({ where: { id: p2.id } });
    assert.equal(stale.state, "STALE");
    assert.equal(await career.ipfs.get(p2.jsonCid), null);
    // prepare again on the same approved application: built on the revoked version 2 -> re-activation to 3
    const p3 = (await prepare(app2)).body.issuance;
    assert.deepEqual([p3.baseVersion, p3.targetVersion], [2, 3]);
    assert.equal((await consent()).r.status, 200);
    assert.equal((await submitted(p3.id, await sendTx(p3.id))).body.issuance.state, "CONFIRMED");
    const onchain = await chain.credentialOf(1n);
    assert.deepEqual([onchain.version, onchain.status], [3, 1]);
    // version 1 objects unpinned after the newer version was confirmed
    assert.equal(await career.ipfs.get(first.jsonCid), null);
    assert.notEqual((await db.credentialIssuance.findUniqueOrThrow({ where: { id: firstId } })).unpinnedAt, null);
    assert.ok(await career.ipfs.get(p3.jsonCid));
  });

  it("encryption key: valid key and linked-wallet signature only; no change during an issuance", async () => {
    const reg = await keyRegistration(w, worker.id, chain);
    assert.equal((await req("PUT", "/encryption-key", { ...reg, publicKey: "AAAA" }, worker)).body.error.code, "INVALID_PUBLIC_KEY");
    const stranger = await workerSide();
    const wrong = await keyRegistration({ ...w, wallet: stranger.wallet }, worker.id, chain);
    assert.equal((await req("PUT", "/encryption-key", wrong, worker)).body.error.code, "INVALID_SIGNATURE");
    const otherUser = await keyRegistration(w, worker.id + 99, chain); // signed for another account
    assert.equal((await req("PUT", "/encryption-key", otherUser, worker)).body.error.code, "INVALID_SIGNATURE");
    assert.equal((await req("PUT", "/encryption-key", reg, worker)).status, 200);
    assert.equal((await req("GET", "/encryption-key", undefined, worker)).body.key.publicKey, w.publicKey);
    await prepare(await reviewed());
    const next = await workerSide();
    const previous = (await req("GET", "/encryption-key", undefined, worker)).body.previous;
    const change = await keyRegistration({ ...next, wallet: w.wallet }, worker.id, chain, previous);
    assert.equal((await req("PUT", "/encryption-key", change, worker)).body.error.code, "ISSUANCE_IN_PROGRESS");
  });

  it("key replacement: bound to the current registration (no signature replay), leaves CareerSBT and confirmed issuances unchanged", async () => {
    const issued = await issueAll(); // first key, credential v1 confirmed
    const get = async () => (await req("GET", "/encryption-key", undefined, worker)).body;
    const first = await db.encryptionKey.findUniqueOrThrow({ where: { userId: worker.id } });
    const firstBody = { publicKey: first.publicKey, signature: first.signature };
    // replaying the registration in effect is refused (its message names no previous registration)
    assert.equal((await req("PUT", "/encryption-key", firstBody, worker)).body.error.code, "INVALID_SIGNATURE");
    // a signature without the current "previous" value is refused
    const lost = await workerSide();
    const k2 = { ...lost, wallet: w.wallet };
    assert.equal((await req("PUT", "/encryption-key", await keyRegistration(k2, worker.id, chain), worker)).body.error.code, "INVALID_SIGNATURE");
    // another wallet cannot sign for this account
    const stranger = await workerSide();
    assert.equal((await req("PUT", "/encryption-key", await keyRegistration({ ...k2, wallet: stranger.wallet }, worker.id, chain, (await get()).previous), worker)).body.error.code, "INVALID_SIGNATURE");

    const tokenId = await chain.tokenOf(w.wallet.address);
    const onchainBefore = await chain.credentialOf(tokenId);
    const nonceBefore = await chain.consentNonce(w.wallet.address);
    const issuanceBefore = await db.credentialIssuance.findUniqueOrThrow({ where: { id: issued } });
    const objectsBefore = [...career.ipfs.objects.keys()].sort();

    const replaced = await req("PUT", "/encryption-key", await keyRegistration(k2, worker.id, chain, (await get()).previous), worker);
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.key.publicKey, lost.publicKey);
    // the first signature cannot bring the earlier key back, the second cannot be replayed either
    assert.equal((await req("PUT", "/encryption-key", firstBody, worker)).body.error.code, "INVALID_SIGNATURE");
    const second = await db.encryptionKey.findUniqueOrThrow({ where: { userId: worker.id } });
    assert.equal((await req("PUT", "/encryption-key", { publicKey: second.publicKey, signature: second.signature }, worker)).body.error.code, "INVALID_SIGNATURE");
    // back to the first public key needs a new signature against the current registration
    const back = await req("PUT", "/encryption-key", await keyRegistration(w, worker.id, chain, (await get()).previous), worker);
    assert.equal(back.status, 200);
    assert.notEqual((await db.encryptionKey.findUniqueOrThrow({ where: { userId: worker.id } })).signature, first.signature);
    assert.equal((await req("PUT", "/encryption-key", { publicKey: second.publicKey, signature: second.signature }, worker)).body.error.code, "INVALID_SIGNATURE");

    // nothing on-chain or about the confirmed issuance changed
    assert.deepEqual(await chain.credentialOf(tokenId), onchainBefore);
    assert.equal(await chain.consentNonce(w.wallet.address), nonceBefore);
    assert.deepEqual(await db.credentialIssuance.findUniqueOrThrow({ where: { id: issued } }), issuanceBefore);
    assert.deepEqual([...career.ipfs.objects.keys()].sort(), objectsBefore);
    assert.equal(await db.credentialIssuance.count(), 1);
  });

  it("key registration race: two replacements signed against the same registration -> one wins, the other KEY_CHANGED or refused", async () => {
    assert.equal((await registerKey()).status, 200);
    const previous = (await req("GET", "/encryption-key", undefined, worker)).body.previous;
    const a = await workerSide();
    const b = await workerSide();
    const rs = await Promise.all([a, b].map(async (s) => req("PUT", "/encryption-key", await keyRegistration({ ...s, wallet: w.wallet }, worker.id, chain, previous), worker)));
    assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.body)));
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => ["KEY_CHANGED", "INVALID_SIGNATURE"].includes(r.body.error.code)));
  });

  it("applications and review: one pending per worker, item validation, cross-category confirmation, approve / reject / cancel", async () => {
    const id = (await apply()).body.application.id;
    assert.equal((await apply()).body.error.code, "APPLICATION_PENDING");
    const put = (body: unknown) => req("PUT", `/admin/career-applications/${id}/items`, body, admin);
    const future = { ...ITEMS, items: [{ workplaceName: "x", workCategoryCode: 1, verifiedMonths: ["2099-01"] }] };
    assert.equal((await put(future)).status, 400);
    assert.equal((await put({ ...ITEMS, items: [{ workplaceName: "x", businessNumber: "111-11-11110", workCategoryCode: 1, verifiedMonths: ["2025-01"] }] })).status, 400);
    assert.equal((await put({ ...ITEMS, items: [{ workplaceName: "x", workCategoryCode: 6, verifiedMonths: ["2025-01"] }] })).status, 400);
    assert.equal((await req("POST", `/admin/career-applications/${id}/approve`, {}, admin)).status, 409); // nothing entered
    const cross = { ...ITEMS, items: [
      { workplaceName: "가상 편의점", businessNumber: BN.b, workCategoryCode: 3, verifiedMonths: ["2025-08"] },
      { workplaceName: "가상 편의점", businessNumber: BN.b, workCategoryCode: 4, verifiedMonths: ["2025-08"] },
    ] };
    assert.equal((await put(cross)).body.error.code, "CATEGORY_CONFIRMATION_REQUIRED");
    const saved = await put({ ...cross, confirmCrossCategory: true });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.application.items[0].businessNumber, "111-11-11119");
    assert.equal((await req("POST", `/admin/career-applications/${id}/approve`, {}, admin)).body.application.status, "APPROVED");
    assert.equal((await put(ITEMS)).status, 409); // not editable after approval
    // reject and cancel purge the temporary data
    const second = (await apply()).body.application.id;
    await req("PUT", `/admin/career-applications/${second}/items`, ITEMS, admin);
    const rej = await req("POST", `/admin/career-applications/${second}/reject`, { reason: "증빙 불일치" }, admin);
    assert.equal(rej.body.application.status, "REJECTED");
    assert.equal(rej.body.application.items.length, 0);
    assert.equal(rej.body.application.subjectName, null);
    const third = (await apply()).body.application.id;
    const other = await makeUser(db, "x@example.test", "WORKER");
    assert.equal((await req("POST", `/career-applications/${third}/cancel`, {}, other)).status, 404);
    assert.equal((await req("POST", `/career-applications/${third}/cancel`, {}, worker)).body.application.status, "CANCELLED");
    assert.equal((await req("GET", "/career-applications", undefined, worker)).body.applications.length, 3);
    // roles
    assert.equal((await req("GET", "/admin/career-applications", undefined, worker)).status, 403);
    assert.equal((await sendForm(api, "/career-applications", admin, {}, [doc()])).status, 403);
  });

  it("retention: an approved application never issued is purged after the retention period; issued ones are not touched", async () => {
    const appId = await reviewed();
    const deps = { db, store: api.store, log: () => {}, now: () => api.clock.now, career: chain, ipfs: career.ipfs, confirmations: 1, approvedRetentionDays: 30 };
    await reconcileAll(deps);
    assert.equal((await db.careerApplication.findUniqueOrThrow({ where: { id: appId } })).purgedAt, null);
    api.clock.now += 31 * 86_400_000;
    await reconcileAll(deps);
    const row = await db.careerApplication.findUniqueOrThrow({ where: { id: appId }, include: { items: true, evidence: true } });
    assert.notEqual(row.purgedAt, null);
    assert.equal(row.items.length, 0);
    assert.notEqual(row.evidence[0].purgedAt, null);
    // a token valid at the moved clock (the old one expired)
    const { token } = issueToken(admin.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 7200 }, Math.floor(api.clock.now / 1000) - 60);
    const late = await api.request("POST", "/admin/credentials/issuances", { applicationId: appId }, bearer(token));
    assert.equal(late.status, 409);
  });

  it("concurrency: simultaneous applications -> one pending; simultaneous preparations -> one open issuance, the others unpinned", async () => {
    const rs = await Promise.all(Array.from({ length: 6 }, () => apply()));
    assert.equal(rs.filter((r) => r.status === 201).length, 1);
    assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.body.error.code === "APPLICATION_PENDING"));
    assert.equal((await storedFiles(api)).evidence.length, 1);
    const id = rs.find((r) => r.status === 201)!.body.application.id;
    await req("PUT", `/admin/career-applications/${id}/items`, ITEMS, admin);
    await req("POST", `/admin/career-applications/${id}/approve`, {}, admin);
    await registerKey();
    const before = career.ipfs.objects.size;
    const ps = await Promise.all(Array.from({ length: 4 }, () => prepare(id)));
    assert.equal(ps.filter((p) => p.status === 201).length, 1, JSON.stringify(ps.map((p) => p.status)));
    assert.equal(await db.credentialIssuance.count(), 1);
    assert.equal(career.ipfs.objects.size, before + 2); // refused preparations left no pinned objects
  });

  it("concurrency: simultaneous cancel and approve of one application -> one outcome; the PDF matches it", async () => {
    for (let round = 0; round < 3; round++) {
      const id = (await apply()).body.application.id;
      await req("PUT", `/admin/career-applications/${id}/items`, ITEMS, admin);
      const [c, a] = await Promise.all([req("POST", `/career-applications/${id}/cancel`, {}, worker), req("POST", `/admin/career-applications/${id}/approve`, {}, admin)]);
      assert.equal([c, a].filter((r) => r.status === 200).length, 1, JSON.stringify([c.body, a.body]));
      const row = await db.careerApplication.findUniqueOrThrow({ where: { id }, include: { evidence: true, items: true } });
      if (c.status === 200) {
        assert.equal(row.status, "CANCELLED");
        assert.notEqual(row.evidence[0].deletedAt, null);
        assert.equal(row.items.length, 0);
      } else {
        assert.equal(row.status, "APPROVED");
        assert.equal(row.evidence[0].deletedAt, null);
        assert.equal(row.items.length, 2);
      }
    }
  });

  it("GET /config exposes the CareerSBT address, ABI, domain, policy hash and the IPFS gateway (no secrets)", async () => {
    const res = await fetch(`${api.base}/config`);
    const body = (await res.json()) as Json;
    assert.equal(body.careerSBT.address, chain.address);
    assert.equal(body.careerSBT.consentPolicyHash, chain.policyHash);
    assert.deepEqual(body.careerSBT.ipfs, { store: "memory", gateway: "/ipfs/", gateways: ["/ipfs/"] });
    assert.equal(body.careerSBT.eip712Domain.verifyingContract, chain.address);
  });
});
