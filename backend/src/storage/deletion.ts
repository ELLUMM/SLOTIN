/**
 * Two-step deletion of evidence originals (stage 9):
 *  1. logical: EvidenceFile.deletedAt is set in the same transaction as the status change
 *     (cancel / reject / revoke / supersede); from then on the file cannot be downloaded
 *  2. physical: after the commit the file is unlinked and purgedAt is set. A failed unlink does not undo
 *     the status change: it is logged with the file id and storage name, and the row keeps
 *     deletedAt != null, purgedAt = null, so the file can be found and removed by hand
 * The row (with its SHA-256) and the review history always stay in the database.
 */
import type { Db } from "../db/client.js";
import type { EvidenceStore } from "./evidence.js";

type Tx = Parameters<Parameters<Db["$transaction"]>[0]>[0];
export type EvidenceLink =
  | { workplaceSubmissionId: { in: number[] } }
  | { careerApplicationId: { in: number[] } };

/** Step 1, inside the status-changing transaction. */
export async function markEvidenceDeleted(tx: Tx, link: EvidenceLink, now: Date): Promise<void> {
  await tx.evidenceFile.updateMany({ where: { ...link, deletedAt: null }, data: { deletedAt: now } });
}

/** Step 2, after the commit. Returns the number of files that could not be removed. */
export async function purgeDeletedEvidence(
  db: Db,
  store: EvidenceStore,
  log: (message: string, detail: unknown) => void,
  link: EvidenceLink,
  now: () => number,
): Promise<number> {
  const files = await db.evidenceFile.findMany({ where: { ...link, deletedAt: { not: null }, purgedAt: null } });
  let failed = 0;
  for (const f of files) {
    if (await store.purge(f.storageName)) {
      await db.evidenceFile.update({ where: { id: f.id }, data: { purgedAt: new Date(now()) } });
    } else {
      failed++;
      log("evidence file purge failed (remove it by hand)", { evidenceFileId: f.id, storageName: f.storageName });
    }
  }
  return failed;
}
