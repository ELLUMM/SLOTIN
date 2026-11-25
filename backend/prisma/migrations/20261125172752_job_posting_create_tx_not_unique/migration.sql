-- DropIndex
DROP INDEX "JobPosting_createTxHash_key";

-- CreateIndex
CREATE INDEX "JobPosting_createTxHash_idx" ON "JobPosting"("createTxHash");
