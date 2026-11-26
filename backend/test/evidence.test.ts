import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { MAX_FILE_BYTES, MAX_REQUEST_BYTES, MAX_TOTAL_BYTES } from "../src/storage/evidence.ts";
import { emptyTestDb, startTestApi, type TestApi } from "./helpers.ts";
import { bigPdf, careerFields, makeUser, NOT_A_DOCUMENT, PDF, PNG, sendChunked, sendForm, storedFiles, type TestUser } from "./review-helpers.ts";

const docs = (...data: Buffer[]) => data.map((d) => ({ field: "documents", data: d }));

describe("evidence files: limits, type check, access, deletion", () => {
  let db: Db;
  let api: TestApi;
  let admin: TestUser;
  let worker: TestUser;
  let logged: { message: string; detail: unknown }[];

  beforeEach(async () => {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    logged = [];
    api = await startTestApi(db, { log: (message, detail) => logged.push({ message, detail }) });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: false });
    worker = await makeUser(db, "worker@example.test", "WORKER");
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  const submit = (files: { field: string; data: Buffer; type?: string }[], user = worker) => sendForm(api, "/careers", user, careerFields(), files);

  it("per-file limit 10 MB (inclusive), evidence total 30 MB and raw body limit are separate; refused uploads leave nothing", async () => {
    assert.equal((await submit(docs(bigPdf(MAX_FILE_BYTES)))).status, 201);
    const tooBig = await submit(docs(PDF, bigPdf(MAX_FILE_BYTES + 1)));
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error.code, "FILE_TOO_LARGE");
    // declared Content-Length above the raw limit: refused before reading
    const declared = await submit(docs(bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024)));
    assert.equal(declared.status, 413);
    assert.equal(declared.body.error.code, "REQUEST_TOO_LARGE");
    // evidence files just over 30 MB while the raw body stays under its limit: stopped while receiving
    const files = docs(bigPdf(MAX_FILE_BYTES), bigPdf(MAX_FILE_BYTES), bigPdf(MAX_FILE_BYTES), bigPdf(100 * 1024));
    assert.ok(files.reduce((n, f) => n + f.data.length, 0) > MAX_TOTAL_BYTES);
    const total = await submit(files);
    assert.equal(total.status, 413);
    assert.equal(total.body.error.code, "UPLOAD_TOO_LARGE");
    assert.equal((await submit(docs(bigPdf(9 * 1024 * 1024), bigPdf(9 * 1024 * 1024), bigPdf(9 * 1024 * 1024)))).status, 201); // 27 MB
    const stored = await storedFiles(api);
    assert.equal(stored.evidence.length, 4);
    assert.deepEqual(stored.tmp, []);
    assert.equal(await db.evidenceFile.count(), 4);
  });

  it("chunked uploads without Content-Length: accepted when small, stopped at the evidence total or the raw limit, temp files removed", async () => {
    const ok = await sendChunked(api, "/careers", worker, careerFields(), docs(PDF));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const eight = bigPdf(8 * 1024 * 1024);
    const files = await sendChunked(api, "/careers", worker, careerFields(), docs(eight, eight, eight, eight));
    assert.equal(files.status, 413);
    assert.equal(files.body.error.code, "UPLOAD_TOO_LARGE");
    // tiny file, but more raw bytes than the limit (data before the first boundary)
    const raw = await sendChunked(api, "/careers", worker, careerFields(), docs(PDF), MAX_REQUEST_BYTES + 1024);
    assert.equal(raw.status, 413);
    assert.equal(raw.body.error.code, "REQUEST_TOO_LARGE");
    const stored = await storedFiles(api);
    assert.equal(stored.evidence.length, 1); // only the accepted request
    assert.deepEqual(stored.tmp, []);
    assert.equal(await db.externalCareer.count(), 1);
    // the server keeps working after the aborted uploads
    assert.equal((await sendChunked(api, "/careers", worker, careerFields(), docs(PNG))).status, 201);
  });

  it("the type comes from the magic bytes: a disguised file is refused (415) together with the valid ones of the request", async () => {
    const res = await submit([
      { field: "documents", data: PDF },
      { field: "documents", data: NOT_A_DOCUMENT, type: "application/pdf" },
    ]);
    assert.equal(res.status, 415);
    assert.equal(res.body.error.code, "UNSUPPORTED_FILE");
    assert.deepEqual(await storedFiles(api), { evidence: [], tmp: [] });
    assert.equal(await db.externalCareer.count(), 0);
    // a PNG declared as PDF is stored as what it is
    const png = await submit([{ field: "documents", data: PNG, type: "application/pdf" }]);
    assert.equal(png.body.career.evidence[0].mimeType, "image/png");
    assert.match((await storedFiles(api)).evidence[0], /\.png$/);
  });

  it("a file field with another name is refused", async () => {
    const res = await submit([{ field: "document", data: PDF }]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "UNEXPECTED_FILE");
    assert.deepEqual(await storedFiles(api), { evidence: [], tmp: [] });
  });

  it("download: the submitter and admins only (others 404), with safe headers", async () => {
    const res = await submit(docs(PDF));
    const fileId = res.body.career.evidence[0].id;
    const get = (u: TestUser) => fetch(`${api.base}/files/${fileId}`, { headers: u.headers });
    const mine = await get(worker);
    assert.equal(mine.status, 200);
    assert.deepEqual(Buffer.from(await mine.arrayBuffer()), PDF);
    assert.equal(mine.headers.get("content-type"), "application/pdf");
    assert.equal(mine.headers.get("x-content-type-options"), "nosniff");
    assert.equal(mine.headers.get("cache-control"), "no-store");
    assert.match(mine.headers.get("content-disposition") ?? "", /^attachment; filename="evidence-\d+\.pdf"$/);
    assert.equal((await get(admin)).status, 200);
    const other = await makeUser(db, "other@example.test", "WORKER");
    assert.equal((await get(other)).status, 404);
    assert.equal((await fetch(`${api.base}/files/${fileId}`)).status, 401);
    for (const bad of ["..%2F..%2Fetc%2Fpasswd", "0", "-1", "1e3"]) {
      assert.equal((await fetch(`${api.base}/files/${bad}`, { headers: worker.headers })).status, 404, bad);
    }
  });

  it("logical vs physical deletion: a failed unlink keeps the status change, blocks access and is logged for manual cleanup (D14)", async () => {
    const res = await submit(docs(PDF));
    const { id, evidence } = res.body.career;
    const original = api.store.purge.bind(api.store);
    api.store.purge = async () => false; // e.g. a permission problem on the disk
    try {
      const rejected = await api.request("POST", `/admin/careers/${id}/reject`, { reason: "증빙 불충분" }, admin.headers);
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.career.status, "REJECTED");
      const row = await db.evidenceFile.findUniqueOrThrow({ where: { id: evidence[0].id } });
      assert.notEqual(row.deletedAt, null); // logically deleted
      assert.equal(row.purgedAt, null); // physically still there
      assert.equal((await storedFiles(api)).evidence.length, 1);
      assert.equal((await fetch(`${api.base}/files/${row.id}`, { headers: worker.headers })).status, 410);
      assert.equal(logged.length, 1);
      assert.deepEqual(logged[0].detail, { evidenceFileId: row.id, storageName: row.storageName });
    } finally {
      api.store.purge = original;
    }
    // a file that is already gone counts as purged
    const second = (await submit(docs(PDF))).body.career;
    const stored = await db.evidenceFile.findFirstOrThrow({ where: { careerId: second.id } });
    await fs.rm(path.join(api.store.fileDir, stored.storageName));
    await api.request("POST", `/careers/${second.id}/cancel`, {}, worker.headers);
    assert.notEqual((await db.evidenceFile.findUniqueOrThrow({ where: { id: stored.id } })).purgedAt, null);
  });

  it("a file missing on disk although not deleted gives 404 FILE_MISSING, not a server error", async () => {
    const res = await submit(docs(PDF));
    const stored = await db.evidenceFile.findFirstOrThrow({ where: { careerId: res.body.career.id } });
    await fs.rm(path.join(api.store.fileDir, stored.storageName));
    const r = await api.request("GET", `/files/${stored.id}`, undefined, worker.headers);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "FILE_MISSING");
  });

  it("storage names are validated before any path is built", () => {
    for (const bad of ["../x.pdf", "a".repeat(32) + ".exe", "A".repeat(32) + ".pdf", "/etc/passwd", "a".repeat(32) + ".pdf/../../x"]) {
      assert.throws(() => api.store.pathOf(bad), /invalid storage name/, bad);
    }
    assert.equal(path.dirname(api.store.pathOf("a".repeat(32) + ".pdf")), api.store.fileDir);
  });
});
