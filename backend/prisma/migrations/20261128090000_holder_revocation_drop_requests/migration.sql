/*
  E1 redesign (DECISIONS.md §16): the worker revokes their own CareerSBT directly (revokeByHolder, no admin
  approval). The request / admin review feature is removed.

  - Guard first: stops (and changes nothing) unless CredentialRevocationRequest is empty. Existing requests
    are never dropped by this migration; they must have been archived and removed before (career data
    archive with the CareerSBT rebind, DECISIONS.md §16).
  - CredentialRevocationRequest is dropped.
  - CredentialRevocation gets "initiator" (ADMIN / HOLDER; existing rows are ADMIN) and an optional
    "reasonDetail" (required for ADMIN, optional for HOLDER). Rows are copied unchanged.
  Generated with `prisma migrate diff`; guard and CHECK constraints added by hand:
  - CredentialRevocation_active_check: while PREPARED / SUBMITTED, activeTokenId = tokenId (ADMIN) or
    'holder:' || tokenId (HOLDER): one open admin and one open holder revocation per token; NULL otherwise
  - CredentialRevocation_values_check: known initiator, reason code and state; HOLDER => WORKER_REQUEST;
    ADMIN => non-empty details; HOLDER details NULL or non-empty; revokedVersion = expectedVersion + 1,
    expectedVersion >= 1
*/
CREATE TEMP TABLE "_slotin_revocation_request_guard" ("rows" INTEGER NOT NULL CHECK ("rows" = 0));
INSERT INTO "_slotin_revocation_request_guard" ("rows") SELECT COUNT(*) FROM "CredentialRevocationRequest";
DROP TABLE "_slotin_revocation_request_guard";

-- DropIndex
DROP INDEX "CredentialRevocationRequest_status_idx";
DROP INDEX "CredentialRevocationRequest_workerId_idx";
DROP INDEX "CredentialRevocationRequest_revocationId_key";
DROP INDEX "CredentialRevocationRequest_pendingWorkerId_key";

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "CredentialRevocationRequest";
PRAGMA foreign_keys=on;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_CredentialRevocation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workerId" INTEGER NOT NULL,
    "owner" TEXT NOT NULL,
    "tokenId" TEXT NOT NULL,
    "expectedVersion" INTEGER NOT NULL,
    "revokedVersion" INTEGER NOT NULL,
    "initiator" TEXT NOT NULL DEFAULT 'ADMIN',
    "reasonCode" TEXT NOT NULL,
    "reasonDetail" TEXT,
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
        ("state" IN ('PREPARED', 'SUBMITTED') AND "activeTokenId" IS NOT NULL
            AND "activeTokenId" = (CASE "initiator" WHEN 'HOLDER' THEN 'holder:' || "tokenId" ELSE "tokenId" END))
        OR ("state" NOT IN ('PREPARED', 'SUBMITTED') AND "activeTokenId" IS NULL)),
    CONSTRAINT "CredentialRevocation_values_check" CHECK (
        "initiator" IN ('ADMIN', 'HOLDER')
        AND "reasonCode" IN ('ISSUANCE_ERROR', 'INVALID_EVIDENCE', 'WORKER_REQUEST', 'OTHER')
        AND "state" IN ('PREPARED', 'SUBMITTED', 'CONFIRMED', 'STALE', 'CANCELLED')
        AND ("initiator" = 'ADMIN' OR "reasonCode" = 'WORKER_REQUEST')
        AND (("initiator" = 'ADMIN' AND "reasonDetail" IS NOT NULL AND length(trim("reasonDetail")) > 0)
            OR ("initiator" = 'HOLDER' AND ("reasonDetail" IS NULL OR length(trim("reasonDetail")) > 0)))
        AND "expectedVersion" >= 1
        AND "revokedVersion" = "expectedVersion" + 1)
);
INSERT INTO "new_CredentialRevocation" ("activeTokenId", "cancelledAt", "confirmedAt", "confirmedBlock", "createdAt", "expectedVersion", "id", "note", "owner", "reasonCode", "reasonDetail", "requestedById", "revokedVersion", "state", "submittedAt", "tokenId", "txHash", "updatedAt", "workerId") SELECT "activeTokenId", "cancelledAt", "confirmedAt", "confirmedBlock", "createdAt", "expectedVersion", "id", "note", "owner", "reasonCode", "reasonDetail", "requestedById", "revokedVersion", "state", "submittedAt", "tokenId", "txHash", "updatedAt", "workerId" FROM "CredentialRevocation";
DROP TABLE "CredentialRevocation";
ALTER TABLE "new_CredentialRevocation" RENAME TO "CredentialRevocation";
CREATE UNIQUE INDEX "CredentialRevocation_activeTokenId_key" ON "CredentialRevocation"("activeTokenId");
CREATE INDEX "CredentialRevocation_workerId_idx" ON "CredentialRevocation"("workerId");
CREATE INDEX "CredentialRevocation_state_idx" ON "CredentialRevocation"("state");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
