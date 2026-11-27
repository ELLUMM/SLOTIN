import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { Db } from "../src/db/client.ts";
import { errorHandler } from "../src/http/errors.ts";
import { EvidenceStore, MAX_FILE_BYTES, MAX_REQUEST_BYTES, MAX_TOTAL_BYTES } from "../src/storage/evidence.ts";
import { emptyTestDb, startTestApi, type TestApi } from "./helpers.ts";
import { bigPdf, makeUser, NOT_A_DOCUMENT, PDF, PNG, sendChunked, sendForm, storedFiles, type TestUser } from "./review-helpers.ts";

const docs = (...data: Buffer[]) => data.map((d) => ({ field: "documents", data: d }));

/**
 * The generic multi-file limits of EvidenceStore.receive (per file 10 MB, evidence total 30 MB, raw body)
 * are no longer used by an endpoint with several files (career applications take exactly one PDF), so
 * they are checked on a minimal app that only receives and stores files.
 */
describe("evidence storage: generic multi-file limits (receive / promote)", () => {
  let api: TestApi;
  let server: ReturnType<express.Express["listen"]>;
  let root: string;
  const nobody = { id: 0, token: "", wallet: null, headers: {} } as TestUser;

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "slotin-evidence-limits-"));
    const store = new EvidenceStore(root);
    const app = express();
    app.post("/upload", async (req, res) => {
      const upload = await store.receive(req, res, { field: "documents", min: 1, max: 5 });
      try {
        const stored = await upload.promote();
        upload.commit();
        res.status(201).json({ files: stored.length });
      } finally {
        await upload.cleanup();
      }
    });
    app.use(errorHandler(() => {}));
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    api = { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store } as TestApi;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(root, { recursive: true, force: true });
  });

  it("per-file limit 10 MB (inclusive), evidence total 30 MB and raw body limit are separate; refused uploads leave nothing", async () => {
    assert.equal((await sendForm(api, "/upload", nobody, {}, docs(bigPdf(MAX_FILE_BYTES)))).status, 201);
    const tooBig = await sendForm(api, "/upload", nobody, {}, docs(PDF, bigPdf(MAX_FILE_BYTES + 1)));
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error.code, "FILE_TOO_LARGE");
    const declared = await sendForm(api, "/upload", nobody, {}, docs(bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024), bigPdf(8 * 1024 * 1024)));
    assert.equal(declared.status, 413);
    assert.equal(declared.body.error.code, "REQUEST_TOO_LARGE");
    const files = docs(bigPdf(MAX_FILE_BYTES), bigPdf(MAX_FILE_BYTES), bigPdf(MAX_FILE_BYTES), bigPdf(100 * 1024));
    assert.ok(files.reduce((n, f) => n + f.data.length, 0) > MAX_TOTAL_BYTES);
    const total = await sendForm(api, "/upload", nobody, {}, files);
    assert.equal(total.status, 413);
    assert.equal(total.body.error.code, "UPLOAD_TOO_LARGE");
    assert.equal((await sendForm(api, "/upload", nobody, {}, docs(bigPdf(9 * 1024 * 1024), bigPdf(9 * 1024 * 1024), bigPdf(9 * 1024 * 1024)))).status, 201);
    const stored = await storedFiles(api);
    assert.equal(stored.evidence.length, 4);
    assert.deepEqual(stored.tmp, []);
  });

  it("chunked uploads without Content-Length: accepted when small, stopped at the evidence total or the raw limit, temp files removed", async () => {
    const before = (await storedFiles(api)).evidence.length;
    assert.equal((await sendChunked(api, "/upload", nobody, {}, docs(PDF))).status, 201);
    const eight = bigPdf(8 * 1024 * 1024);
    const files = await sendChunked(api, "/upload", nobody, {}, docs(eight, eight, eight, eight));
    assert.equal(files.status, 413);
    assert.equal(files.body.error.code, "UPLOAD_TOO_LARGE");
    const raw = await sendChunked(api, "/upload", nobody, {}, docs(PDF), MAX_REQUEST_BYTES + 1024);
    assert.equal(raw.status, 413);
    assert.equal(raw.body.error.code, "REQUEST_TOO_LARGE");
    const stored = await storedFiles(api);
    assert.equal(stored.evidence.length, before + 1);
    assert.deepEqual(stored.tmp, []);
    assert.equal((await sendChunked(api, "/upload", nobody, {}, docs(PNG))).status, 201); // server keeps working
  });

  it("a disguised file is refused (415) together with the valid ones of the request; another field name is refused", async () => {
    const before = await storedFiles(api);
    const res = await sendForm(api, "/upload", nobody, {}, [
      { field: "documents", data: PDF },
      { field: "documents", data: NOT_A_DOCUMENT, type: "application/pdf" },
    ]);
    assert.equal(res.status, 415);
    assert.equal(res.body.error.code, "UNSUPPORTED_FILE");
    const other = await sendForm(api, "/upload", nobody, {}, [{ field: "document", data: PDF }]);
    assert.equal(other.status, 400);
    assert.equal(other.body.error.code, "UNEXPECTED_FILE");
    assert.deepEqual(await storedFiles(api), before);
  });
});

describe("evidence files of career applications: one PDF, access, deletion", () => {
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

  const submit = (files: { field: string; data: Buffer; type?: string }[], user = worker) => sendForm(api, "/career-applications", user, {}, files);
  const one = (data: Buffer, type?: string) => [{ field: "document", data, type }];

  it("exactly one file, and it must be a PDF by its magic bytes (a PNG or a disguised file is refused)", async () => {
    const png = await submit(one(PNG, "application/pdf"));
    assert.equal(png.status, 415);
    assert.match(png.body.error.message, /Only PDF/);
    assert.equal((await submit(one(NOT_A_DOCUMENT, "application/pdf"))).status, 415);
    const two = await submit([...one(PDF), ...one(PDF)]);
    assert.equal(two.status, 400);
    assert.equal(two.body.error.code, "TOO_MANY_FILES");
    assert.equal((await submit([])).status, 400);
    assert.deepEqual(await storedFiles(api), { evidence: [], tmp: [] });
    assert.equal(await db.careerApplication.count(), 0);
    const ok = await submit(one(PDF));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.application.evidence[0].mimeType, "application/pdf");
    assert.match((await storedFiles(api)).evidence[0], /\.pdf$/);
  });

  it("download: the submitter and admins only (others 404), with safe headers", async () => {
    const fileId = (await submit(one(PDF))).body.application.evidence[0].id;
    const get = (u: TestUser) => fetch(`${api.base}/files/${fileId}`, { headers: u.headers });
    const mine = await get(worker);
    assert.equal(mine.status, 200);
    assert.deepEqual(Buffer.from(await mine.arrayBuffer()), PDF);
    assert.equal(mine.headers.get("content-type"), "application/pdf");
    assert.equal(mine.headers.get("x-content-type-options"), "nosniff");
    assert.equal(mine.headers.get("cache-control"), "no-store");
    assert.match(mine.headers.get("content-disposition") ?? "", /^attachment; filename="evidence-\d+\.pdf"$/);
    assert.equal((await get(admin)).status, 200);
    assert.equal((await get(await makeUser(db, "other@example.test", "WORKER"))).status, 404);
    assert.equal((await fetch(`${api.base}/files/${fileId}`)).status, 401);
    for (const bad of ["..%2F..%2Fetc%2Fpasswd", "0", "-1", "1e3"]) {
      assert.equal((await fetch(`${api.base}/files/${bad}`, { headers: worker.headers })).status, 404, bad);
    }
  });

  it("logical vs physical deletion: a failed unlink keeps the status change, blocks access and is logged (D14)", async () => {
    const { id, evidence } = (await submit(one(PDF))).body.application;
    const original = api.store.purge.bind(api.store);
    api.store.purge = async () => false;
    try {
      const rejected = await api.request("POST", `/admin/career-applications/${id}/reject`, { reason: "증빙 불충분" }, admin.headers);
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.application.status, "REJECTED");
      const row = await db.evidenceFile.findUniqueOrThrow({ where: { id: evidence[0].id } });
      assert.notEqual(row.deletedAt, null);
      assert.equal(row.purgedAt, null);
      assert.equal((await storedFiles(api)).evidence.length, 1);
      assert.equal((await fetch(`${api.base}/files/${row.id}`, { headers: worker.headers })).status, 410);
      assert.deepEqual(logged[0].detail, { evidenceFileId: row.id, storageName: row.storageName });
    } finally {
      api.store.purge = original;
    }
    // a file that is already gone counts as purged
    const second = (await submit(one(PDF))).body.application;
    const stored = await db.evidenceFile.findFirstOrThrow({ where: { careerApplicationId: second.id } });
    await fs.rm(path.join(api.store.fileDir, stored.storageName));
    await api.request("POST", `/career-applications/${second.id}/cancel`, {}, worker.headers);
    assert.notEqual((await db.evidenceFile.findUniqueOrThrow({ where: { id: stored.id } })).purgedAt, null);
  });

  it("a file missing on disk although not deleted gives 404 FILE_MISSING, not a server error", async () => {
    const res = await submit(one(PDF));
    const stored = await db.evidenceFile.findFirstOrThrow({ where: { careerApplicationId: res.body.application.id } });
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
