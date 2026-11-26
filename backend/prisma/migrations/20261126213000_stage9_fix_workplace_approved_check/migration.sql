/*
  Stage 9 fix (hand-written): the previous migration's Workplace_approved_check let
  approvedSubmissionId IS NOT NULL with approvedBusinessNumber IS NULL pass, because a SQLite CHECK whose
  expression is NULL counts as satisfied. Redefines Workplace with explicit IS NOT NULL tests. Rows are
  copied unchanged (any row violating the corrected rule makes this migration fail instead of passing).
*/
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Workplace" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ownerId" INTEGER NOT NULL,
    "businessNumber" TEXT NOT NULL,
    "approvedSubmissionId" INTEGER,
    "approvedBusinessNumber" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Workplace_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Workplace_approvedSubmissionId_fkey" FOREIGN KEY ("approvedSubmissionId") REFERENCES "WorkplaceSubmission" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Workplace_approved_check" CHECK (
        ("approvedSubmissionId" IS NULL AND "approvedBusinessNumber" IS NULL)
        OR ("approvedSubmissionId" IS NOT NULL AND "approvedBusinessNumber" IS NOT NULL AND "approvedBusinessNumber" = "businessNumber")
    )
);
INSERT INTO "new_Workplace" ("id", "ownerId", "businessNumber", "approvedSubmissionId", "approvedBusinessNumber", "createdAt")
SELECT "id", "ownerId", "businessNumber", "approvedSubmissionId", "approvedBusinessNumber", "createdAt" FROM "Workplace";
DROP TABLE "Workplace";
ALTER TABLE "new_Workplace" RENAME TO "Workplace";
CREATE UNIQUE INDEX "Workplace_approvedSubmissionId_key" ON "Workplace"("approvedSubmissionId");
CREATE UNIQUE INDEX "Workplace_approvedBusinessNumber_key" ON "Workplace"("approvedBusinessNumber");
CREATE INDEX "Workplace_ownerId_idx" ON "Workplace"("ownerId");
CREATE UNIQUE INDEX "Workplace_ownerId_businessNumber_key" ON "Workplace"("ownerId", "businessNumber");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
