/**
 * One-off rebinding of the LOCAL development database to a redeployed CareerSBT (DECISIONS.md §15.14:
 * CareerSBT redeployed without on-chain revocation reasons). Changes only the CareerContractBinding row.
 * DeploymentBinding (JobEscrow) and every other row are left untouched.
 *
 * Refuses unless all of these hold:
 *   - CHAIN_NETWORK=localhost, chain id 31337, DATABASE_URL is data/local.db
 *   - the career deployment record passes the shared checks against the chain (same checks as startup)
 *   - CAREER_REBIND_TO equals the record's CareerSBT address (explicit confirmation)
 *   - the database holds no career data at all (applications, items, keys, issuances, revocations, revocation
 *     requests, career evidence): everything of that kind is tied to the old contract (key messages name it)
 *     — unless CAREER_REBIND_ARCHIVE=1 (approved 2026-11-27, DECISIONS.md §16 E1): then the career rows are
 *     archived and removed from local.db in the same transaction as the rebind:
 *       1. VACUUM INTO data/archive/local-<stamp>-career-archive-before-rebind.db; integrity_check ok and every
 *          career table's row count and content hash equal in the archive and in local.db
 *       2. one transaction: delete the career rows (child tables first) + update the binding
 *       3. afterwards: career tables empty, every other table's content hash unchanged
 *     Uploaded evidence files on disk are not touched (the archive keeps their rows).
 * A backup (VACUUM INTO backend/data/archive/) is written and checked before the change.
 *
 * Usage: CAREER_REBIND_TO=0x... [CAREER_REBIND_ARCHIVE=1] npm run career:rebind
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as ethers from "ethers";
import { CONSENT_POLICY_FILE, verifyCareerDeployment } from "../../shared/deployment/career.ts";
import { loadCareerRecord } from "../src/chain/career-startup.ts";
import { BACKEND_ROOT, loadEnv } from "../src/config/env.ts";
import { createDb } from "../src/db/client.ts";

function fail(msg: string): never {
  console.error(`REFUSED: ${msg}`);
  process.exit(1);
}

const env = loadEnv();
if (env.network !== "localhost") fail(`CHAIN_NETWORK is ${env.network}; only the local development database can be rebound`);
const dbFile = new URL(env.databaseUrl.replace(/^file:/, "file://")).pathname;
if (path.resolve(dbFile) !== path.resolve(BACKEND_ROOT, "data", "local.db")) fail(`DATABASE_URL is not data/local.db (${dbFile})`);

const provider = new ethers.JsonRpcProvider(env.rpcUrl, undefined, { staticNetwork: true });
const db = createDb(env.databaseUrl);
try {
  const chainId = Number((await provider.getNetwork()).chainId);
  if (chainId !== 31337) fail(`chain id ${chainId}, expected 31337`);
  const record = await loadCareerRecord(env.career.deploymentFile);
  const policyHash = ethers.keccak256(await readFile(path.resolve(BACKEND_ROOT, "..", CONSENT_POLICY_FILE)));
  const escrowRecord = JSON.parse(await readFile(env.deploymentFile, "utf8")) as { contracts: { Forwarder: { address: string } } };
  const checks = await verifyCareerDeployment(provider, record, ethers, policyHash, escrowRecord.contracts.Forwarder.address);
  for (const c of checks) console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}  (${c.detail})`);
  if (!checks.every((c) => c.ok)) fail("the career deployment record does not match the chain");
  if ((process.env.CAREER_REBIND_TO ?? "").toLowerCase() !== record.address.toLowerCase()) fail(`set CAREER_REBIND_TO=${record.address} to confirm`);

  // career tables in deletion order (children first); the request table exists only before its migration
  const tables = (await db.$queryRawUnsafe<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name);
  const CAREER: { table: string; where?: string }[] = [
    ...(tables.includes("CredentialRevocationRequest") ? [{ table: "CredentialRevocationRequest" }] : []),
    { table: "CredentialRevocation" },
    { table: "CredentialIssuance" },
    { table: "EvidenceFile", where: `"careerApplicationId" IS NOT NULL` },
    { table: "CareerItem" },
    { table: "CareerApplication" },
    { table: "EncryptionKey" },
  ];
  const OTHER: { table: string; where?: string }[] = [
    ...["User", "WalletNonce", "Workplace", "WorkplaceSubmission", "JobPosting", "Application", "RelayRequest", "DeploymentBinding"].map((table) => ({ table })),
    { table: "EvidenceFile", where: `"careerApplicationId" IS NULL` },
  ];
  const snapshot = async (client: typeof db, t: { table: string; where?: string }) => {
    const rows = await client.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM "${t.table}"${t.where ? ` WHERE ${t.where}` : ""} ORDER BY 1`);
    const json = JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Date ? v.toISOString() : v));
    return { rows: rows.length, hash: createHash("sha256").update(json).digest("hex").slice(0, 16) };
  };
  const label = (t: { table: string; where?: string }) => (t.where ? `${t.table} (${t.where})` : t.table);
  const careerBefore = new Map<string, { rows: number; hash: string }>();
  for (const t of CAREER) careerBefore.set(label(t), await snapshot(db, t));
  const otherBefore = new Map<string, { rows: number; hash: string }>();
  for (const t of OTHER) otherBefore.set(label(t), await snapshot(db, t));
  console.log("career data:", Object.fromEntries([...careerBefore].map(([k, v]) => [k, v.rows])));
  const hasCareer = [...careerBefore.values()].some((v) => v.rows > 0);
  const archive = process.env.CAREER_REBIND_ARCHIVE === "1";
  if (hasCareer && !archive) fail("the database holds career data tied to the current CareerSBT (CAREER_REBIND_ARCHIVE=1 archives and removes it)");

  const before = await db.careerContractBinding.findUnique({ where: { id: 1 } });
  const escrowBefore = await db.deploymentBinding.findUnique({ where: { id: 1 } });
  if (before === null) fail("no CareerSBT binding yet (the backend binds on first start; nothing to rebind)");
  if (before.address.toLowerCase() === record.address.toLowerCase()) fail("already bound to this CareerSBT");
  console.log(`binding before: ${before.address} (block hash ${before.deployBlockHash}, chain ${before.chainId})`);

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const backup = path.resolve(BACKEND_ROOT, "data", "archive", `local-${stamp}-${hasCareer ? "career-archive" : "before-career-rebind"}-before-rebind.db`);
  await db.$executeRawUnsafe(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  const check = createDb(`file:${backup}`);
  const integrity = await check.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
  const backedUp = await check.careerContractBinding.findUnique({ where: { id: 1 } });
  const archived = new Map<string, { rows: number; hash: string }>();
  for (const t of CAREER) archived.set(label(t), await snapshot(check, t));
  await check.$disconnect();
  if (integrity[0]?.integrity_check !== "ok" || backedUp?.address !== before.address) fail(`backup check failed (${backup})`);
  for (const [k, v] of careerBefore) {
    const a = archived.get(k)!;
    if (a.rows !== v.rows || a.hash !== v.hash) fail(`archive differs for ${k} (${a.rows}/${a.hash} vs ${v.rows}/${v.hash}); nothing changed`);
  }
  console.log(`backup / archive: ${backup} (integrity ok, career tables identical: ${[...archived].map(([k, v]) => `${k} ${v.rows} rows ${v.hash}`).join("; ")})`);

  // one transaction: remove the archived career rows, then rebind
  const ops = [
    ...CAREER.map((t) => db.$executeRawUnsafe(`DELETE FROM "${t.table}"${t.where ? ` WHERE ${t.where}` : ""}`)),
    db.careerContractBinding.updateMany({
      where: { id: 1, address: before.address, deployBlockHash: before.deployBlockHash },
      data: { chainId: record.chainId, address: record.address, deployBlockHash: record.deployBlockHash, boundAt: new Date() },
    }),
  ];
  const results = await db.$transaction(ops);
  const done = results.at(-1) as { count: number };
  if (done.count !== 1) fail("the binding changed meanwhile (restore the backup)");
  for (const t of CAREER) {
    const n = (await snapshot(db, t)).rows;
    if (n !== 0) fail(`${label(t)} still has ${n} rows (restore the backup)`);
  }
  for (const t of OTHER) {
    const a = await snapshot(db, t);
    const b = otherBefore.get(label(t))!;
    if (a.rows !== b.rows || a.hash !== b.hash) fail(`${label(t)} changed (restore the backup)`);
  }
  console.log(`other tables unchanged: ${[...otherBefore].map(([k, v]) => `${k} ${v.rows}`).join(", ")}`);
  const after = await db.careerContractBinding.findUniqueOrThrow({ where: { id: 1 } });
  const escrowAfter = await db.deploymentBinding.findUnique({ where: { id: 1 } });
  if (JSON.stringify(escrowAfter) !== JSON.stringify(escrowBefore)) fail("DeploymentBinding changed (restore the backup)");
  console.log(`binding after:  ${after.address} (block hash ${after.deployBlockHash}, chain ${after.chainId})`);
  console.log("DeploymentBinding unchanged. Restore = replace data/local.db with the backup / archive.");
} finally {
  await db.$disconnect();
  provider.destroy();
}
