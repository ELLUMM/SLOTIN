/*
  Gas sponsoring (DECISIONS.md §9-9, §16 F): operational fields of RelayRequest — decoded function, signature
  hash (recognises an already used request), the signed request JSON (explicit retry, unclear outcomes) and
  the outer transaction limits of the last attempt. Existing rows are copied (none expected: the relay was
  not implemented before). Generated with `prisma migrate diff`; CHECK added by hand:
  - RelayRequest_values_check: known status, attemptCount >= 0, SUBMITTED / SUCCEEDED / FAILED have a tx hash
*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_RelayRequest" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "signer" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "forwarderNonce" TEXT NOT NULL,
    "deadline" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "functionName" TEXT NOT NULL DEFAULT '',
    "signatureHash" TEXT NOT NULL DEFAULT '',
    "requestJson" TEXT NOT NULL DEFAULT '',
    "gasLimit" TEXT,
    "maxFeePerGas" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "txHash" TEXT,
    "gasUsed" TEXT,
    "gasCostWei" TEXT,
    "failureReason" TEXT,
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "RelayRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RelayRequest_values_check" CHECK (
        "status" IN ('RECEIVED', 'SUBMITTED', 'SUCCEEDED', 'FAILED', 'REJECTED', 'UNKNOWN')
        AND "attemptCount" >= 0
        AND ("status" NOT IN ('SUBMITTED', 'SUCCEEDED', 'FAILED') OR "txHash" IS NOT NULL))
);
INSERT INTO "new_RelayRequest" ("attemptCount", "deadline", "failureReason", "forwarderNonce", "gasCostWei", "gasUsed", "id", "requestDigest", "requestedAt", "signer", "status", "target", "txHash", "updatedAt", "userId") SELECT "attemptCount", "deadline", "failureReason", "forwarderNonce", "gasCostWei", "gasUsed", "id", "requestDigest", "requestedAt", "signer", "status", "target", "txHash", "updatedAt", "userId" FROM "RelayRequest";
DROP TABLE "RelayRequest";
ALTER TABLE "new_RelayRequest" RENAME TO "RelayRequest";
CREATE UNIQUE INDEX "RelayRequest_requestDigest_key" ON "RelayRequest"("requestDigest");
CREATE INDEX "RelayRequest_userId_requestedAt_idx" ON "RelayRequest"("userId", "requestedAt");
CREATE INDEX "RelayRequest_status_idx" ON "RelayRequest"("status");
CREATE INDEX "RelayRequest_signatureHash_idx" ON "RelayRequest"("signatureHash");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

