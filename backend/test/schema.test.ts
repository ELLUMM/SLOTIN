import assert from "node:assert/strict";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { keccak256 } from "ethers";
import { buildTermsDocument, canonicalTermsJson, computeTermsHash, parseCanonicalTerms } from "../../shared/terms/terms.ts";
import { BACKEND_ROOT } from "../src/config/env.ts";
import { createDb, type Db } from "../src/db/client.ts";
import { assertTestDatabaseUrl, emptyTestDb, TEST_DATABASE_FILE } from "./helpers.ts";

const TX = `0x${"ab".repeat(32)}`;

async function fixture(db: Db, workCategoryCode = 1) {
  const owner = await db.user.create({ data: { email: "owner@example.test", passwordHash: "x", role: "EMPLOYER" } });
  const workplace = await db.workplace.create({
    data: { ownerId: owner.id, name: "슬롯인 카페", address: "서울", workCategoryCode, industryStatus: "APPROVED" },
  });
  return { owner, workplace };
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
    const { workplace } = await fixture(db, 1); // approved as cafe
    const created = await posting(db, workplace.id, 1);
    const hashBefore = computeTermsHash(parseCanonicalTerms(created.termsJson), keccak256);

    await db.workplace.update({ where: { id: workplace.id }, data: { workCategoryCode: 2, name: "슬롯인 식당" } });

    const after = await db.jobPosting.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(after.termsJson, created.termsJson);
    const doc = parseCanonicalTerms(after.termsJson);
    assert.equal(doc.workCategoryCode, "1"); // confirmed at creation, inside the hashed original
    assert.equal(doc.workplaceName, "슬롯인 카페");
    assert.equal(computeTermsHash(doc, keccak256), hashBefore);
    assert.equal((await db.workplace.findUniqueOrThrow({ where: { id: workplace.id } })).workCategoryCode, 2);
    // the posting has no separate category column: the category lives only in termsJson (and on-chain)
    assert.equal("workCategoryCode" in after, false);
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
