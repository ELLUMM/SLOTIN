/*
  C stage (DECISIONS.md §16): the recent-work period is never a hiring condition (display only), so the unused
  JobPosting.recentWorkWithinDays column is removed. The terms schema v1 keeps the optional field (hash
  compatibility); the API keeps refusing it.

  - Guard first: stops (and changes nothing) unless every recentWorkWithinDays is NULL.
  - JobPosting is redefined without the column; rows, ids, indexes and the foreign key are kept.
  - CHECK constraints on the qualification copies (the hashed terms text is authoritative):
    externalMonthsMin 0..600, slotinCountMin 0..100, qualificationCombine AND / OR.
*/
CREATE TEMP TABLE "_slotin_recent_work_guard" ("rows" INTEGER NOT NULL CHECK ("rows" = 0));
INSERT INTO "_slotin_recent_work_guard" ("rows") SELECT COUNT(*) FROM "JobPosting" WHERE "recentWorkWithinDays" IS NOT NULL;
DROP TABLE "_slotin_recent_work_guard";

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_JobPosting" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workplaceId" INTEGER NOT NULL,
    "wage" TEXT NOT NULL,
    "workStart" BIGINT NOT NULL,
    "workEnd" BIGINT NOT NULL,
    "termsJson" TEXT NOT NULL,
    "termsSalt" TEXT NOT NULL,
    "termsSchemaVersion" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "workplaceName" TEXT NOT NULL,
    "workLocation" TEXT NOT NULL,
    "breakMinutes" INTEGER,
    "duties" TEXT,
    "externalMonthsMin" INTEGER NOT NULL,
    "slotinCountMin" INTEGER NOT NULL,
    "qualificationCombine" TEXT NOT NULL,
    "chainJobId" TEXT,
    "createTxHash" TEXT,
    "activatedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobPosting_workplaceId_fkey" FOREIGN KEY ("workplaceId") REFERENCES "Workplace" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JobPosting_qualification_check" CHECK (
        "externalMonthsMin" BETWEEN 0 AND 600
        AND "slotinCountMin" BETWEEN 0 AND 100
        AND "qualificationCombine" IN ('AND', 'OR')
    )
);
INSERT INTO "new_JobPosting" ("id", "workplaceId", "wage", "workStart", "workEnd", "termsJson", "termsSalt", "termsSchemaVersion", "title", "workplaceName", "workLocation", "breakMinutes", "duties", "externalMonthsMin", "slotinCountMin", "qualificationCombine", "chainJobId", "createTxHash", "activatedAt", "createdAt")
SELECT "id", "workplaceId", "wage", "workStart", "workEnd", "termsJson", "termsSalt", "termsSchemaVersion", "title", "workplaceName", "workLocation", "breakMinutes", "duties", "externalMonthsMin", "slotinCountMin", "qualificationCombine", "chainJobId", "createTxHash", "activatedAt", "createdAt" FROM "JobPosting";
DROP TABLE "JobPosting";
ALTER TABLE "new_JobPosting" RENAME TO "JobPosting";
CREATE UNIQUE INDEX "JobPosting_chainJobId_key" ON "JobPosting"("chainJobId");
CREATE INDEX "JobPosting_workplaceId_idx" ON "JobPosting"("workplaceId");
CREATE INDEX "JobPosting_createTxHash_idx" ON "JobPosting"("createTxHash");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
