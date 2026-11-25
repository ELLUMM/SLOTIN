-- CreateTable
CREATE TABLE "User" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "walletAddress" TEXT,
    "walletLinkedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "WalletNonce" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WalletNonce_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EmployerVerification" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "documentPath" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" INTEGER,
    "reviewedAt" DATETIME,
    "rejectReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmployerVerification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EmployerVerification_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Workplace" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ownerId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "workCategoryCode" INTEGER NOT NULL,
    "industryStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "industryReviewedById" INTEGER,
    "industryReviewedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Workplace_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Workplace_industryReviewedById_fkey" FOREIGN KEY ("industryReviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ExternalCareer" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "workplaceName" TEXT NOT NULL,
    "workCategoryCode" INTEGER NOT NULL,
    "startDate" DATETIME NOT NULL,
    "endDate" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" INTEGER,
    "verifiedAt" DATETIME,
    "rejectReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalCareer_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ExternalCareer_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CareerDocument" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "careerId" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CareerDocument_careerId_fkey" FOREIGN KEY ("careerId") REFERENCES "ExternalCareer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "JobPosting" (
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
    "recentWorkWithinDays" INTEGER,
    "chainJobId" TEXT,
    "createTxHash" TEXT,
    "activatedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobPosting_workplaceId_fkey" FOREIGN KEY ("workplaceId") REFERENCES "Workplace" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Application" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "postingId" INTEGER NOT NULL,
    "workerId" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Application_postingId_fkey" FOREIGN KEY ("postingId") REFERENCES "JobPosting" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Application_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RelayRequest" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "signer" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "forwarderNonce" TEXT NOT NULL,
    "deadline" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "txHash" TEXT,
    "gasUsed" TEXT,
    "gasCostWei" TEXT,
    "failureReason" TEXT,
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "RelayRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DeploymentBinding" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "chainId" INTEGER NOT NULL,
    "escrowAddress" TEXT NOT NULL,
    "deployBlockHash" TEXT NOT NULL,
    "boundAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_walletAddress_key" ON "User"("walletAddress");

-- CreateIndex
CREATE UNIQUE INDEX "WalletNonce_nonce_key" ON "WalletNonce"("nonce");

-- CreateIndex
CREATE INDEX "WalletNonce_userId_idx" ON "WalletNonce"("userId");

-- CreateIndex
CREATE INDEX "EmployerVerification_userId_idx" ON "EmployerVerification"("userId");

-- CreateIndex
CREATE INDEX "EmployerVerification_status_idx" ON "EmployerVerification"("status");

-- CreateIndex
CREATE INDEX "Workplace_ownerId_idx" ON "Workplace"("ownerId");

-- CreateIndex
CREATE INDEX "ExternalCareer_workerId_idx" ON "ExternalCareer"("workerId");

-- CreateIndex
CREATE INDEX "ExternalCareer_status_idx" ON "ExternalCareer"("status");

-- CreateIndex
CREATE INDEX "CareerDocument_careerId_idx" ON "CareerDocument"("careerId");

-- CreateIndex
CREATE UNIQUE INDEX "JobPosting_chainJobId_key" ON "JobPosting"("chainJobId");

-- CreateIndex
CREATE UNIQUE INDEX "JobPosting_createTxHash_key" ON "JobPosting"("createTxHash");

-- CreateIndex
CREATE INDEX "JobPosting_workplaceId_idx" ON "JobPosting"("workplaceId");

-- CreateIndex
CREATE INDEX "Application_workerId_idx" ON "Application"("workerId");

-- CreateIndex
CREATE UNIQUE INDEX "Application_postingId_workerId_key" ON "Application"("postingId", "workerId");

-- CreateIndex
CREATE UNIQUE INDEX "RelayRequest_requestDigest_key" ON "RelayRequest"("requestDigest");

-- CreateIndex
CREATE INDEX "RelayRequest_userId_requestedAt_idx" ON "RelayRequest"("userId", "requestedAt");

-- CreateIndex
CREATE INDEX "RelayRequest_status_idx" ON "RelayRequest"("status");
