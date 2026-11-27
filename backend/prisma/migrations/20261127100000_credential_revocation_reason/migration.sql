/*
  Off-chain revocation reasons (DECISIONS.md §15.14). CareerSBT no longer records a reason; the reason code
  and details live only here, readable by admins and the credential's owner. Adds one table, changes no
  existing table or row. Generated with `prisma migrate diff`, CHECK constraints added by hand:
  - CredentialRevocation_active_check: activeTokenId = tokenId exactly while PREPARED / SUBMITTED (one open
    revocation per token)
  - CredentialRevocation_values_check: known reason code and state, non-empty details, revokedVersion =
    expectedVersion + 1, expectedVersion >= 1
*/
-- CreateTable
CREATE TABLE "CredentialRevocation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "owner" TEXT NOT NULL,
    "tokenId" TEXT NOT NULL,
    "expectedVersion" INTEGER NOT NULL,
    "revokedVersion" INTEGER NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "reasonDetail" TEXT NOT NULL,
    "requestedById" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PREPARED',
    "activeTokenId" TEXT,
    "txHash" TEXT,
    "submittedAt" DATETIME,
    "confirmedAt" DATETIME,
    "confirmedBlock" INTEGER,
    "cancelledAt" DATETIME,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CredentialRevocation_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CredentialRevocation_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CredentialRevocation_active_check" CHECK (
        ("state" IN ('PREPARED', 'SUBMITTED') AND "activeTokenId" IS NOT NULL AND "activeTokenId" = "tokenId")
        OR ("state" NOT IN ('PREPARED', 'SUBMITTED') AND "activeTokenId" IS NULL)),
    CONSTRAINT "CredentialRevocation_values_check" CHECK (
        "reasonCode" IN ('ISSUANCE_ERROR', 'INVALID_EVIDENCE', 'WORKER_REQUEST', 'OTHER')
        AND "state" IN ('PREPARED', 'SUBMITTED', 'CONFIRMED', 'STALE', 'CANCELLED')
        AND length(trim("reasonDetail")) > 0
        AND "expectedVersion" >= 1
        AND "revokedVersion" = "expectedVersion" + 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "CredentialRevocation_activeTokenId_key" ON "CredentialRevocation"("activeTokenId");

-- CreateIndex
CREATE INDEX "CredentialRevocation_workerId_idx" ON "CredentialRevocation"("workerId");

-- CreateIndex
CREATE INDEX "CredentialRevocation_state_idx" ON "CredentialRevocation"("state");
