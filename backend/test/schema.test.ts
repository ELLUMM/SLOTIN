import assert from "node:assert/strict";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { keccak256 } from "ethers";
import { buildTermsDocument, canonicalTermsJson, computeTermsHash, parseCanonicalTerms } from "../../shared/terms/terms.ts";
import { BACKEND_ROOT } from "../src/config/env.ts";
import { createDb, type Db } from "../src/db/client.ts";
import { assertTestDatabaseUrl, emptyTestDb, TEST_DATABASE_FILE } from "./helpers.ts";

const TX = `0x${"ab".repeat(32)}`;

/** An employer with one approved workplace (business number 123-45-67891, fictitious). */
async function fixture(db: Db, workCategoryCode = 1) {
  const owner = await db.user.create({ data: { email: "owner@example.test", passwordHash: "x", role: "EMPLOYER" } });
  const workplace = await db.workplace.create({ data: { ownerId: owner.id, businessNumber: "1234567891" } });
  const submission = await db.workplaceSubmission.create({
    data: { workplaceId: workplace.id, name: "슬롯인 카페", address: "서울", workCategoryCode, status: "APPROVED" },
  });
  await db.workplace.update({ where: { id: workplace.id }, data: { approvedSubmissionId: submission.id, approvedBusinessNumber: "1234567891" } });
  return { owner, workplace, submission };
}

/** A posting row with a terms original built by the shared module for the workplace's category. */
async function posting(db: Db, workplaceId: number, category: number, over: { chainJobId?: string; createTxHash?: string } = {}) {
  const doc = buildTermsDocument({
    chainId: "31337",
    escrow: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
    employer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    wage: "50000000000000000000",
    workStart: "1796000000",
    workEnd: "1796028800",
    workCategoryCode: String(category),
    workplaceName: "슬롯인 카페",
    workLocation: "서울",
    title: "주말 바리스타",
    qualification: { externalMonthsMin: "0", slotinCountMin: "0", combine: "OR" },
    salt: `0x${"01".repeat(32)}`,
  });
  return db.jobPosting.create({
    data: {
      workplaceId,
      wage: doc.wage,
      workStart: BigInt(doc.workStart),
      workEnd: BigInt(doc.workEnd),
      termsJson: canonicalTermsJson(doc),
      termsSalt: doc.salt,
      termsSchemaVersion: doc.schemaVersion,
      title: doc.title,
      workplaceName: doc.workplaceName,
      workLocation: doc.workLocation,
      externalMonthsMin: 0,
      slotinCountMin: 0,
      qualificationCombine: "OR",
      ...over,
    },
  });
}

describe("JobPosting <-> on-chain job link", () => {
  let db: Db;
  beforeEach(async () => {
    if (db) await db.$disconnect();
    db = await emptyTestDb();
  });
  after(async () => db?.$disconnect());

  it("postings with different job ids may share one creating transaction (e.g. an external executeBatch)", async () => {
    const { workplace } = await fixture(db);
    await posting(db, workplace.id, 1, { chainJobId: "7", createTxHash: TX });
    await posting(db, workplace.id, 1, { chainJobId: "8", createTxHash: TX });
    assert.equal(await db.jobPosting.count({ where: { createTxHash: TX } }), 2);
  });

  it("an on-chain job id can still be linked to one posting only", async () => {
    const { workplace } = await fixture(db);
    await posting(db, workplace.id, 1, { chainJobId: "7", createTxHash: TX });
    await assert.rejects(
      posting(db, workplace.id, 1, { chainJobId: "7", createTxHash: `0x${"cd".repeat(32)}` }),
      (e: unknown) => (e as { code?: string }).code === "P2002",
    );
    // drafts without a job id are not affected by the constraint
    await posting(db, workplace.id, 1);
    await posting(db, workplace.id, 1);
    assert.equal(await db.jobPosting.count({ where: { chainJobId: null } }), 2);
  });
});

describe("work category snapshot: current workplace category vs the posting's confirmed terms", () => {
  let db: Db;
  beforeEach(async () => {
    if (db) await db.$disconnect();
    db = await emptyTestDb();
  });
  after(async () => db?.$disconnect());

  it("changing the workplace later does not change the posting's terms original, category or hash", async () => {
    const { workplace, submission } = await fixture(db, 1); // approved as cafe
    const created = await posting(db, workplace.id, 1);
    const hashBefore = computeTermsHash(parseCanonicalTerms(created.termsJson), keccak256);

    // a re-review approved later with another category and name replaces the details in effect
    const next = await db.workplaceSubmission.create({
      data: { workplaceId: workplace.id, name: "슬롯인 식당", address: "서울", workCategoryCode: 2, status: "APPROVED" },
    });
    await db.workplaceSubmission.update({ where: { id: submission.id }, data: { status: "SUPERSEDED" } });
    await db.workplace.update({ where: { id: workplace.id }, data: { approvedSubmissionId: next.id } });

    const after = await db.jobPosting.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(after.termsJson, created.termsJson);
    const doc = parseCanonicalTerms(after.termsJson);
    assert.equal(doc.workCategoryCode, "1"); // confirmed at creation, inside the hashed original
    assert.equal(doc.workplaceName, "슬롯인 카페");
    assert.equal(computeTermsHash(doc, keccak256), hashBefore);
    const current = await db.workplace.findUniqueOrThrow({ where: { id: workplace.id }, include: { approvedSubmission: true } });
    assert.equal(current.approvedSubmission?.workCategoryCode, 2);
    // the posting has no separate category column: the category lives only in termsJson (and on-chain)
    assert.equal("workCategoryCode" in after, false);
  });
});

describe("stage 9 CHECK constraints (hand-written in the migration)", () => {
  let db: Db;
  beforeEach(async () => {
    if (db) await db.$disconnect();
    db = await emptyTestDb();
  });
  after(async () => db?.$disconnect());

  const rejected = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => /CHECK constraint failed|constraint/i.test(String((e as Error).message)));
  const file = (over: { workplaceSubmissionId?: number; careerId?: number }, ownerId: number, n: number) =>
    db.evidenceFile.create({ data: { ownerId, storageName: `${String(n).padStart(32, "0")}.pdf`, mimeType: "application/pdf", sizeBytes: 1, sha256: "0".repeat(64), ...over } });

  it("an evidence file is linked to exactly one workplace submission or one career", async () => {
    const { owner, submission } = await fixture(db);
    const career = await db.externalCareer.create({
      data: { workerId: owner.id, workplaceName: "x", businessNumber: "1111111119", workCategoryCode: 1, startDate: "2025-01-01", endDate: "2025-01-31" },
    });
    await file({ workplaceSubmissionId: submission.id }, owner.id, 1);
    await file({ careerId: career.id }, owner.id, 2);
    await rejected(file({}, owner.id, 3));
    await rejected(file({ workplaceSubmissionId: submission.id, careerId: career.id }, owner.id, 4));
    await rejected(db.evidenceFile.updateMany({ where: { careerId: career.id }, data: { workplaceSubmissionId: submission.id } }));
  });

  it("pendingWorkplaceId is set exactly while PENDING and equals the workplace id; one PENDING per workplace", async () => {
    const { workplace } = await fixture(db);
    const base = { workplaceId: workplace.id, name: "n", address: "a", workCategoryCode: 1 };
    await rejected(db.workplaceSubmission.create({ data: { ...base } })); // PENDING without the key
    await rejected(db.workplaceSubmission.create({ data: { ...base, status: "REJECTED", pendingWorkplaceId: workplace.id } }));
    await rejected(db.workplaceSubmission.create({ data: { ...base, pendingWorkplaceId: workplace.id + 1000 } }));
    await db.workplaceSubmission.create({ data: { ...base, pendingWorkplaceId: workplace.id } });
    await assert.rejects(db.workplaceSubmission.create({ data: { ...base, pendingWorkplaceId: workplace.id } }), (e: unknown) => (e as { code?: string }).code === "P2002");
  });

  it("approvedSubmissionId and approvedBusinessNumber change together and match the workplace's number", async () => {
    const { workplace } = await fixture(db);
    await rejected(db.workplace.update({ where: { id: workplace.id }, data: { approvedBusinessNumber: null } }));
    await rejected(db.workplace.update({ where: { id: workplace.id }, data: { approvedSubmissionId: null } }));
    await rejected(db.workplace.update({ where: { id: workplace.id }, data: { approvedBusinessNumber: "1111111119" } }));
    const other = await db.user.create({ data: { email: "o@example.test", passwordHash: "x", role: "EMPLOYER" } });
    const second = await db.workplace.create({ data: { ownerId: other.id, businessNumber: "1234567891" } });
    const s2 = await db.workplaceSubmission.create({ data: { workplaceId: second.id, name: "n", address: "a", workCategoryCode: 1, status: "APPROVED" } });
    await assert.rejects(
      db.workplace.update({ where: { id: second.id }, data: { approvedSubmissionId: s2.id, approvedBusinessNumber: "1234567891" } }),
      (e: unknown) => (e as { code?: string }).code === "P2002", // one approved workplace per number
    );
    await assert.rejects(db.workplace.create({ data: { ownerId: other.id, businessNumber: "1234567891" } }), (e: unknown) => (e as { code?: string }).code === "P2002");
  });
});

describe("test database guard", () => {
  it("accepts only backend/data/test.db", () => {
    assert.equal(assertTestDatabaseUrl("file:./data/test.db"), "file:./data/test.db");
    assert.equal(assertTestDatabaseUrl(`file:${TEST_DATABASE_FILE}`), `file:${TEST_DATABASE_FILE}`);
    for (const url of [
      undefined,
      "file:./data/local.db",
      "file:./data/sepolia.db",
      `file:${path.join(BACKEND_ROOT, "data", "local.db")}`,
      "file:./data/test.db.bak",
      "file:./other/test.db",
      "file:/tmp/test.db",
      "postgres://localhost/test.db",
    ]) {
      assert.throws(() => assertTestDatabaseUrl(url), /Refusing to use/, String(url));
    }
  });

  it("the table-clearing helper refuses the development database before touching it", async () => {
    const local = createDb(`file:${path.join(BACKEND_ROOT, "data", "local.db")}`);
    try {
      const before = await local.deploymentBinding.count(); // read only
      await assert.rejects(emptyTestDb("file:./data/local.db"), /Refusing to use/);
      await assert.rejects(emptyTestDb("file:./data/sepolia.db"), /Refusing to use/);
      assert.equal(await local.deploymentBinding.count(), before);
    } finally {
      await local.$disconnect();
    }
  });
});
