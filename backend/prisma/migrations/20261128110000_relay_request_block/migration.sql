/*
  RelayRequest.blockNumber: block of the receipt, so screens read the chain state at or after it after a
  sponsored transaction (DECISIONS.md §16 F). Nullable column added; existing rows unchanged.
*/
-- AlterTable
ALTER TABLE "RelayRequest" ADD COLUMN "blockNumber" INTEGER;

