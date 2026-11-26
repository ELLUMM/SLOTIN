/*
  Warnings:

  - You are about to drop the `CareerDocument` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `EmployerVerification` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the column `verifiedAt` on the `ExternalCareer` table. All the data in the column will be lost.
  - You are about to drop the column `address` on the `Workplace` table. All the data in the column will be lost.
  - You are about to drop the column `industryReviewedAt` on the `Workplace` table. All the data in the column will be lost.
  - You are about to drop the column `industryReviewedById` on the `Workplace` table. All the data in the column will be lost.
  - You are about to drop the column `industryStatus` on the `Workplace` table. All the data in the column will be lost.
  - You are about to drop the column `name` on the `Workplace` table. All the data in the column will be lost.
  - You are about to drop the column `workCategoryCode` on the `Workplace` table. All the data in the column will be lost.
  - Added the required column `businessNumber` to the `ExternalCareer` table without a default value. This is not possible if the table is not empty.
  - Added the required column `businessNumber` to the `Workplace` table without a default value. This is not possible if the table is not empty.


  Edited by hand (stage 9): CHECK constraints added below (Prisma does not model them):
  - EvidenceFile is linked to exactly one workplace submission or one external career
  - WorkplaceSubmission.pendingWorkplaceId = workplaceId exactly while the status is PENDING
  - Workplace.approvedSubmissionId and approvedBusinessNumber are set together, and the approved number
    is the workplace's own number
  A later migration that redefines these tables must keep them (test/schema.test.ts checks them).
  Existing Workplace / ExternalCareer rows cannot be converted (no business number): the copy below fails
  on a non-empty table instead of losing data silently. The stage 9 databases have no such rows.
*/
-- DropIndex
DROP INDEX "CareerDocument_careerId_idx";

-- DropIndex
DROP INDEX "EmployerVerification_status_idx";

-- DropIndex
DROP INDEX "EmployerVerification_userId_idx";

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "CareerDocument";
PRAGMA foreign_keys=on;

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "EmployerVerification";
PRAGMA foreign_keys=on;

-- CreateTable
CREATE TABLE "WorkplaceSubmission" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workplaceId" INTEGER NOT NULL,
    "pendingWorkplaceId" INTEGER,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "workCategoryCode" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "rejectReason" TEXT,
    "revokedById" INTEGER,
    "revokedAt" DATETIME,
    "revokeReason" TEXT,
    "cancelledAt" DATETIME,
    "supersededAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkplaceSubmission_workplaceId_fkey" FOREIGN KEY ("workplaceId") REFERENCES "Workplace" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WorkplaceSubmission_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WorkplaceSubmission_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WorkplaceSubmission_pending_check" CHECK (
        ("status" = 'PENDING' AND "pendingWorkplaceId" IS NOT NULL AND "pendingWorkplaceId" = "workplaceId")
        OR ("status" <> 'PENDING' AND "pendingWorkplaceId" IS NULL)
    )
);

-- CreateTable
CREATE TABLE "EvidenceFile" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ownerId" INTEGER NOT NULL,
    "workplaceSubmissionId" INTEGER,
    "careerId" INTEGER,
    "storageName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "deletedAt" DATETIME,
    "purgedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EvidenceFile_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_workplaceSubmissionId_fkey" FOREIGN KEY ("workplaceSubmissionId") REFERENCES "WorkplaceSubmission" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_careerId_fkey" FOREIGN KEY ("careerId") REFERENCES "ExternalCareer" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_one_link_check" CHECK (("workplaceSubmissionId" IS NULL) <> ("careerId" IS NULL))
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ExternalCareer" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "workplaceName" TEXT NOT NULL,
    "businessNumber" TEXT NOT NULL,
    "workCategoryCode" INTEGER NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "rejectReason" TEXT,
    "revokedById" INTEGER,
    "revokedAt" DATETIME,
    "revokeReason" TEXT,
    "cancelledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalCareer_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ExternalCareer_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ExternalCareer_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ExternalCareer" ("createdAt", "endDate", "id", "rejectReason", "reviewedById", "startDate", "status", "workCategoryCode", "workerId", "workplaceName") SELECT "createdAt", "endDate", "id", "rejectReason", "reviewedById", "startDate", "status", "workCategoryCode", "workerId", "workplaceName" FROM "ExternalCareer";
DROP TABLE "ExternalCareer";
ALTER TABLE "new_ExternalCareer" RENAME TO "ExternalCareer";
CREATE INDEX "ExternalCareer_workerId_idx" ON "ExternalCareer"("workerId");
CREATE INDEX "ExternalCareer_status_idx" ON "ExternalCareer"("status");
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
        OR ("approvedSubmissionId" IS NOT NULL AND "approvedBusinessNumber" = "businessNumber")
    )
);
INSERT INTO "new_Workplace" ("createdAt", "id", "ownerId") SELECT "createdAt", "id", "ownerId" FROM "Workplace";
DROP TABLE "Workplace";
ALTER TABLE "new_Workplace" RENAME TO "Workplace";
CREATE UNIQUE INDEX "Workplace_approvedSubmissionId_key" ON "Workplace"("approvedSubmissionId");
CREATE UNIQUE INDEX "Workplace_approvedBusinessNumber_key" ON "Workplace"("approvedBusinessNumber");
CREATE INDEX "Workplace_ownerId_idx" ON "Workplace"("ownerId");
CREATE UNIQUE INDEX "Workplace_ownerId_businessNumber_key" ON "Workplace"("ownerId", "businessNumber");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "WorkplaceSubmission_pendingWorkplaceId_key" ON "WorkplaceSubmission"("pendingWorkplaceId");

-- CreateIndex
CREATE INDEX "WorkplaceSubmission_workplaceId_idx" ON "WorkplaceSubmission"("workplaceId");

-- CreateIndex
CREATE INDEX "WorkplaceSubmission_status_idx" ON "WorkplaceSubmission"("status");

-- CreateIndex
CREATE UNIQUE INDEX "EvidenceFile_storageName_key" ON "EvidenceFile"("storageName");

-- CreateIndex
CREATE INDEX "EvidenceFile_ownerId_idx" ON "EvidenceFile"("ownerId");

-- CreateIndex
CREATE INDEX "EvidenceFile_workplaceSubmissionId_idx" ON "EvidenceFile"("workplaceSubmissionId");

-- CreateIndex
CREATE INDEX "EvidenceFile_careerId_idx" ON "EvidenceFile"("careerId");

-- CreateIndex
CREATE INDEX "EvidenceFile_deletedAt_purgedAt_idx" ON "EvidenceFile"("deletedAt", "purgedAt");
