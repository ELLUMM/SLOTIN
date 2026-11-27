/*
  D·E1 (DECISIONS.md §16, approved 2026-11-27):
  1. Removes the stage 9 ExternalCareer flow (replaced by CareerSBT): the ExternalCareer table and the
     EvidenceFile.careerId link. GUARD: the migration fails (and changes nothing) unless ExternalCareer has no
     rows and no EvidenceFile row has careerId set. Every EvidenceFile row (workplace submissions, career
     applications) is copied unchanged.
  2. Adds CredentialRevocationRequest (a worker's request to stop using the CareerSBT, reviewed by an admin).
  Generated with `prisma migrate diff`; guard, CHECK constraints and statement order written by hand:
  - EvidenceFile_one_link_check: exactly one of workplaceSubmissionId / careerApplicationId
  - CredentialRevocationRequest_pending_check: pendingWorkerId = workerId exactly while PENDING
  - CredentialRevocationRequest_values_check: known status, non-empty details, ACCEPTED <=> revocationId,
    REJECTED => rejectReason
*/
-- Guard: refuse when external-career data exists (CHECK violation aborts the migration)
CREATE TEMP TABLE "_slotin_external_career_guard" ("rows" INTEGER NOT NULL CHECK ("rows" = 0));
INSERT INTO "_slotin_external_career_guard" ("rows")
  SELECT (SELECT COUNT(*) FROM "ExternalCareer") + (SELECT COUNT(*) FROM "EvidenceFile" WHERE "careerId" IS NOT NULL);
DROP TABLE "_slotin_external_career_guard";

-- RedefineTables: EvidenceFile without careerId (rows copied unchanged)
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_EvidenceFile" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ownerId" INTEGER NOT NULL,
    "workplaceSubmissionId" INTEGER,
    "careerApplicationId" INTEGER,
    "storageName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "deletedAt" DATETIME,
    "purgedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EvidenceFile_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_workplaceSubmissionId_fkey" FOREIGN KEY ("workplaceSubmissionId") REFERENCES "WorkplaceSubmission" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_careerApplicationId_fkey" FOREIGN KEY ("careerApplicationId") REFERENCES "CareerApplication" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_one_link_check" CHECK (
        ("workplaceSubmissionId" IS NOT NULL) + ("careerApplicationId" IS NOT NULL) = 1)
);
INSERT INTO "new_EvidenceFile" ("careerApplicationId", "createdAt", "deletedAt", "id", "mimeType", "ownerId", "purgedAt", "sha256", "sizeBytes", "storageName", "workplaceSubmissionId") SELECT "careerApplicationId", "createdAt", "deletedAt", "id", "mimeType", "ownerId", "purgedAt", "sha256", "sizeBytes", "storageName", "workplaceSubmissionId" FROM "EvidenceFile";
DROP TABLE "EvidenceFile";
ALTER TABLE "new_EvidenceFile" RENAME TO "EvidenceFile";
CREATE UNIQUE INDEX "EvidenceFile_storageName_key" ON "EvidenceFile"("storageName");
CREATE INDEX "EvidenceFile_ownerId_idx" ON "EvidenceFile"("ownerId");
CREATE INDEX "EvidenceFile_workplaceSubmissionId_idx" ON "EvidenceFile"("workplaceSubmissionId");
CREATE INDEX "EvidenceFile_careerApplicationId_idx" ON "EvidenceFile"("careerApplicationId");
CREATE INDEX "EvidenceFile_deletedAt_purgedAt_idx" ON "EvidenceFile"("deletedAt", "purgedAt");

-- DropTable ExternalCareer (after nothing references it)
DROP INDEX "ExternalCareer_workerId_idx";
DROP INDEX "ExternalCareer_status_idx";
DROP TABLE "ExternalCareer";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateTable
CREATE TABLE "CredentialRevocationRequest" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "pendingWorkerId" INTEGER,
    "tokenId" TEXT NOT NULL,
    "reasonDetail" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "rejectReason" TEXT,
    "revocationId" INTEGER,
    "cancelledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CredentialRevocationRequest_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CredentialRevocationRequest_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CredentialRevocationRequest_revocationId_fkey" FOREIGN KEY ("revocationId") REFERENCES "CredentialRevocation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CredentialRevocationRequest_pending_check" CHECK (
        ("status" = 'PENDING' AND "pendingWorkerId" IS NOT NULL AND "pendingWorkerId" = "workerId")
        OR ("status" <> 'PENDING' AND "pendingWorkerId" IS NULL)),
    CONSTRAINT "CredentialRevocationRequest_values_check" CHECK (
        "status" IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')
        AND length(trim("reasonDetail")) > 0
        AND (("status" = 'ACCEPTED') = ("revocationId" IS NOT NULL))
        AND ("status" <> 'REJECTED' OR ("rejectReason" IS NOT NULL AND length(trim("rejectReason")) > 0)))
);
CREATE UNIQUE INDEX "CredentialRevocationRequest_pendingWorkerId_key" ON "CredentialRevocationRequest"("pendingWorkerId");
CREATE UNIQUE INDEX "CredentialRevocationRequest_revocationId_key" ON "CredentialRevocationRequest"("revocationId");
CREATE INDEX "CredentialRevocationRequest_workerId_idx" ON "CredentialRevocationRequest"("workerId");
CREATE INDEX "CredentialRevocationRequest_status_idx" ON "CredentialRevocationRequest"("status");
