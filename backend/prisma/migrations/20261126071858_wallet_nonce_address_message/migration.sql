/*
  Warnings:

  - Added the required column `address` to the `WalletNonce` table without a default value. This is not possible if the table is not empty.
  - Added the required column `message` to the `WalletNonce` table without a default value. This is not possible if the table is not empty.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_WalletNonce" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WalletNonce_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_WalletNonce" ("createdAt", "expiresAt", "id", "nonce", "usedAt", "userId") SELECT "createdAt", "expiresAt", "id", "nonce", "usedAt", "userId" FROM "WalletNonce";
DROP TABLE "WalletNonce";
ALTER TABLE "new_WalletNonce" RENAME TO "WalletNonce";
CREATE UNIQUE INDEX "WalletNonce_nonce_key" ON "WalletNonce"("nonce");
CREATE INDEX "WalletNonce_userId_idx" ON "WalletNonce"("userId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
