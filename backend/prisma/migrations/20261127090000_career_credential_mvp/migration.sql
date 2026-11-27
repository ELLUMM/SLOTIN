/*
  Career credential MVP (DECISIONS.md §15): career applications (one PDF, admin-entered careers), worker
  encryption keys, credential issuances and the CareerSBT binding. EvidenceFile gets a third link
  (career application). Data-preserving: existing EvidenceFile rows are copied unchanged (one of the two
  old links is set, so the new CHECK holds); no table is dropped (ExternalCareer stays, no longer used).
  Hand-written CHECK constraints (Prisma cannot express them; test/schema.test.ts checks them; every
  condition is written so that it is never NULL, because SQLite lets a NULL CHECK pass):
  - EvidenceFile_one_link_check: exactly one of workplaceSubmissionId / careerId / careerApplicationId
  - CareerApplication_pending_check: pendingWorkerId = workerId exactly while PENDING (one pending per worker)
  - CredentialIssuance_active_check: activeWorkerId = workerId exactly while PREPARED / CONSENTED /
    SUBMITTED (one open issuance per worker)
  - CareerItem_category_check: work category 1..5
*/
-- CreateTable
CREATE TABLE "CareerApplication" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "pendingWorkerId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "subjectName" TEXT,
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "rejectReason" TEXT,
    "cancelledAt" DATETIME,
    "purgedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CareerApplication_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CareerApplication_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CareerApplication_pending_check" CHECK (
        ("status" = 'PENDING' AND "pendingWorkerId" IS NOT NULL AND "pendingWorkerId" = "workerId")
        OR ("status" <> 'PENDING' AND "pendingWorkerId" IS NULL))
);

-- CreateTable
CREATE TABLE "CareerItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "applicationId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "workplaceName" TEXT NOT NULL,
    "businessNumber" TEXT,
    "workCategoryCode" INTEGER NOT NULL,
    "jobTitle" TEXT,
    "verifiedMonths" TEXT NOT NULL,
    CONSTRAINT "CareerItem_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "CareerApplication" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CareerItem_category_check" CHECK ("workCategoryCode" IS NOT NULL AND "workCategoryCode" BETWEEN 1 AND 5)
);

-- CreateTable
CREATE TABLE "EncryptionKey" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "publicKey" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EncryptionKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CredentialIssuance" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "applicationId" INTEGER NOT NULL,
    "workerId" INTEGER NOT NULL,
    "activeWorkerId" INTEGER,
    "state" TEXT NOT NULL DEFAULT 'PREPARED',
    "owner" TEXT NOT NULL,
    "tokenId" TEXT,
    "baseVersion" INTEGER NOT NULL,
    "targetVersion" INTEGER NOT NULL,
    "jsonCid" TEXT NOT NULL,
    "pdfCid" TEXT NOT NULL,
    "jsonHash" TEXT NOT NULL,
    "months" TEXT,
    "jsonPlain" TEXT,
    "proofNonce" TEXT,
    "deadline" BIGINT NOT NULL,
    "consentSignature" TEXT,
    "consentedAt" DATETIME,
    "txHash" TEXT,
    "submittedAt" DATETIME,
    "confirmedAt" DATETIME,
    "confirmedBlock" INTEGER,
    "unpinnedAt" DATETIME,
    "purgedAt" DATETIME,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CredentialIssuance_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "CareerApplication" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CredentialIssuance_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CredentialIssuance_active_check" CHECK (
        ("state" IN ('PREPARED', 'CONSENTED', 'SUBMITTED') AND "activeWorkerId" IS NOT NULL AND "activeWorkerId" = "workerId")
        OR ("state" NOT IN ('PREPARED', 'CONSENTED', 'SUBMITTED') AND "activeWorkerId" IS NULL))
);

-- CreateTable
CREATE TABLE "CareerContractBinding" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "chainId" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "deployBlockHash" TEXT NOT NULL,
    "boundAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_EvidenceFile" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ownerId" INTEGER NOT NULL,
    "workplaceSubmissionId" INTEGER,
    "careerId" INTEGER,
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
    CONSTRAINT "EvidenceFile_careerId_fkey" FOREIGN KEY ("careerId") REFERENCES "ExternalCareer" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_careerApplicationId_fkey" FOREIGN KEY ("careerApplicationId") REFERENCES "CareerApplication" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EvidenceFile_one_link_check" CHECK (
        ("workplaceSubmissionId" IS NOT NULL) + ("careerId" IS NOT NULL) + ("careerApplicationId" IS NOT NULL) = 1)
);
INSERT INTO "new_EvidenceFile" ("careerId", "createdAt", "deletedAt", "id", "mimeType", "ownerId", "purgedAt", "sha256", "sizeBytes", "storageName", "workplaceSubmissionId") SELECT "careerId", "createdAt", "deletedAt", "id", "mimeType", "ownerId", "purgedAt", "sha256", "sizeBytes", "storageName", "workplaceSubmissionId" FROM "EvidenceFile";
DROP TABLE "EvidenceFile";
ALTER TABLE "new_EvidenceFile" RENAME TO "EvidenceFile";
CREATE UNIQUE INDEX "EvidenceFile_storageName_key" ON "EvidenceFile"("storageName");
CREATE INDEX "EvidenceFile_ownerId_idx" ON "EvidenceFile"("ownerId");
CREATE INDEX "EvidenceFile_workplaceSubmissionId_idx" ON "EvidenceFile"("workplaceSubmissionId");
CREATE INDEX "EvidenceFile_careerId_idx" ON "EvidenceFile"("careerId");
CREATE INDEX "EvidenceFile_careerApplicationId_idx" ON "EvidenceFile"("careerApplicationId");
CREATE INDEX "EvidenceFile_deletedAt_purgedAt_idx" ON "EvidenceFile"("deletedAt", "purgedAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "CareerApplication_pendingWorkerId_key" ON "CareerApplication"("pendingWorkerId");

-- CreateIndex
CREATE INDEX "CareerApplication_workerId_idx" ON "CareerApplication"("workerId");

-- CreateIndex
CREATE INDEX "CareerApplication_status_idx" ON "CareerApplication"("status");

-- CreateIndex
CREATE UNIQUE INDEX "CareerItem_applicationId_position_key" ON "CareerItem"("applicationId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "EncryptionKey_userId_key" ON "EncryptionKey"("userId");

-- CreateIndex
CREATE INDEX "CredentialIssuance_applicationId_idx" ON "CredentialIssuance"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "CredentialIssuance_activeWorkerId_key" ON "CredentialIssuance"("activeWorkerId");

-- CreateIndex
CREATE INDEX "CredentialIssuance_workerId_idx" ON "CredentialIssuance"("workerId");

-- CreateIndex
CREATE INDEX "CredentialIssuance_state_idx" ON "CredentialIssuance"("state");

