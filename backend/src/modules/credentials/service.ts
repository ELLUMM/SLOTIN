/**
 * Career credential issuance (DECISIONS.md §15.6). States of CredentialIssuance:
 *   PREPARED   files encrypted for the worker and stored on IPFS; waiting for the worker's consent
 *   CONSENTED  the worker decrypted the real IPFS objects (JSON hash and PDF proof match) and signed the
 *              EIP-712 consent; waiting for the admin's CareerSBT transaction
 *   SUBMITTED  the admin reported the transaction hash
 *   CONFIRMED  receipt succeeded with enough confirmations, a CareerSBT registration event with this
 *              token / version / JSON hash, and credentialOf at (or beyond) this version
 *   STALE      the on-chain credential moved to another version before this one was registered
 *   EXPIRED    the consent deadline (chain time) passed and this JSON hash was never registered
 * Safety rules:
 *   - temporary data (PDF, careers, subject name, plaintext JSON) is purged only after CONFIRMED
 *   - nothing is purged or unpinned while an issuance is SUBMITTED or its outcome is unknown; the
 *     reconciler re-reads the chain at startup and periodically (also finds a registration whose
 *     transaction hash was never reported)
 *   - IPFS objects are unpinned only for an EXPIRED / STALE issuance after checking that its JSON hash
 *     was never registered, for the previous version after a newer one is CONFIRMED, and for the
 *     uploads of a preparation attempt that ended without an issuance row (never referenced)
 *   - no transaction is ever sent or re-sent by the backend
 */
import fs from "node:fs/promises";
import type { WindowCounter } from "../../auth/rate-limit.js";
import type { ExtractionDeps } from "./extract/index.js";
import { getAddress, keccak256, verifyTypedData } from "ethers";
import {
  buildCredential,
  canonicalCredentialJson,
  computeCredentialHash,
  currentKstMonth,
  decodeMonths,
  encodeMonths,
  summaryMonths,
} from "../../../../shared/career/credential.js";
import { encryptFile, fromBase64Url, type HpkeSuite, importPublicKey, pdfDecryptionProof, sha256Hex } from "../../../../shared/career/container.js";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor } from "../../../../shared/career/typed-data.js";
import { generateSalt } from "../../../../shared/terms/terms.js";
import type { CareerChain } from "../../chain/career.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { CredentialIssuance } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { markEvidenceDeleted, purgeDeletedEvidence } from "../../storage/deletion.js";
import type { CidStore } from "../../storage/ipfs.js";
import { invalidState, isUniqueViolation, notFound, type ReviewDeps } from "../common.js";

export interface CredentialDeps extends ReviewDeps {
  career: CareerChain;
  ipfs: CidStore;
  hpke: HpkeSuite;
  /** consent validity after preparation (chain time) */
  consentTtlSeconds: number;
  /** blocks a registration needs before CONFIRMED (local 1) */
  confirmations: number;
  /** temporary data of an approved application that was never issued is purged after this many days */
  approvedRetentionDays: number;
  /** career extraction (admin review aid); the route answers 503 without it */
  extraction?: ExtractionDeps & { limit: WindowCounter };
}

/** What the reconciler and purge need (also run from the server's periodic job). */
export type CoreDeps = Pick<CredentialDeps, "db" | "store" | "log" | "now" | "career" | "ipfs" | "confirmations" | "approvedRetentionDays">;

export const ACTIVE_STATES = ["PREPARED", "CONSENTED", "SUBMITTED"] as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 403 unless the admin's linked wallet is the current CareerSBT owner (the account that sends the tx). */
export async function assertCareerOwner(deps: Pick<CredentialDeps, "career">, wallet: string | null) {
  const owner = await chainRead(() => deps.career.owner());
  if (wallet === null || !same(wallet, owner)) {
    throw new AppError(403, "ADMIN_WALLET_MISMATCH", "Your linked wallet is not the current CareerSBT owner");
  }
}

/** On-chain token and version of a wallet (version 0 = no token). */
async function onchainState(career: CareerChain, owner: string) {
  const tokenId = await career.tokenOf(owner);
  if (tokenId === 0n) return { tokenId, version: 0, status: 0, jsonHash: null as string | null };
  const c = await career.credentialOf(tokenId);
  return { tokenId, version: c.version, status: c.status, jsonHash: c.jsonHash };
}

// ------------------------------------------------------------------------------------------ prepare

/** Builds, encrypts and stores the credential of an APPROVED application (admin). */
export async function prepareIssuance(deps: CredentialDeps, applicationId: number): Promise<CredentialIssuance> {
  const { db } = deps;
  const app = await db.careerApplication.findUnique({
    where: { id: applicationId },
    include: { items: { orderBy: { position: "asc" } }, evidence: true, worker: { include: { encryptionKey: true } } },
  });
  if (app === null) throw notFound();
  if (app.status !== "APPROVED" || app.purgedAt !== null) throw invalidState("Only an approved application whose data is still kept can be issued");
  if ((await db.credentialIssuance.count({ where: { applicationId, state: "CONFIRMED" } })) > 0) throw invalidState("This application was already issued");
  const evidence = app.evidence.find((e) => e.deletedAt === null);
  if (evidence === undefined || app.items.length === 0 || app.subjectName === null || app.reviewedAt === null) {
    throw invalidState("The application has no evidence or no reviewed careers");
  }
  const wallet = app.worker.walletAddress;
  if (wallet === null) throw invalidState("The worker has no linked wallet");
  if (app.worker.encryptionKey === null) throw new AppError(409, "ENCRYPTION_KEY_REQUIRED", "The worker has not registered a file encryption key yet");
  if ((await db.credentialIssuance.count({ where: { workerId: app.workerId, state: { in: [...ACTIVE_STATES] } } })) > 0) {
    throw new AppError(409, "ISSUANCE_IN_PROGRESS", "This worker already has an issuance in progress");
  }

  const { career, ipfs, hpke } = deps;
  const [chain, chainTime] = await chainRead(() => Promise.all([onchainState(career, wallet), career.latestBlockTime()]));
  const targetVersion = chain.version + 1;

  const pdf = new Uint8Array(await fs.readFile(deps.store.pathOf(evidence.storageName)));
  const recordedSha256 = `0x${evidence.sha256.toLowerCase()}`; // stored as plain hex (stage 9)
  if ((await sha256Hex(pdf)) !== recordedSha256) {
    throw new AppError(500, "EVIDENCE_INTEGRITY", "The stored evidence file does not match its recorded SHA-256");
  }
  const workerKey = await importPublicKey(fromBase64Url(app.worker.encryptionKey.publicKey));
  // every object this attempt uploads; removed again if the attempt ends without an issuance row
  const uploaded: string[] = [];
  try {
    const pdfCid = await ipfs.put(await encryptFile(hpke, workerKey, pdf));
    uploaded.push(pdfCid);
    const doc = buildCredential(
      {
        chainId: career.chainId,
        contract: career.address,
        owner: wallet,
        version: targetVersion,
        subjectName: app.subjectName,
        careers: app.items.map((i) => ({
          workplaceName: i.workplaceName,
          ...(i.businessNumber !== null ? { businessNumber: i.businessNumber } : {}),
          workCategoryCode: i.workCategoryCode,
          ...(i.jobTitle !== null ? { jobTitle: i.jobTitle } : {}),
          verifiedMonths: i.verifiedMonths.split(","),
        })),
        evidence: { cid: pdfCid, sha256: recordedSha256 },
        reviewedAt: app.reviewedAt.toISOString(),
        salt: generateSalt(),
      },
      currentKstMonth(deps.now()),
    );
    const json = canonicalCredentialJson(doc);
    const jsonHash = computeCredentialHash(doc, keccak256);
    const jsonCid = await ipfs.put(await encryptFile(hpke, workerKey, new TextEncoder().encode(json)));
    uploaded.push(jsonCid);
    return await db.credentialIssuance.create({
      data: {
        applicationId,
        workerId: app.workerId,
        activeWorkerId: app.workerId,
        owner: getAddress(wallet),
        tokenId: chain.tokenId === 0n ? null : chain.tokenId.toString(),
        baseVersion: chain.version,
        targetVersion,
        jsonCid,
        pdfCid,
        jsonHash,
        months: encodeMonths(summaryMonths(doc)).toString(),
        jsonPlain: json,
        proofNonce: generateSalt(),
        deadline: chainTime + BigInt(deps.consentTtlSeconds),
      },
    });
  } catch (e) {
    // JSON upload, document build or DB write failed (or another preparation won the race): nothing
    // references this attempt's uploads, so they are unpinned before the original error is reported
    await discardUploads(deps, uploaded, applicationId);
    if (isUniqueViolation(e)) throw new AppError(409, "ISSUANCE_IN_PROGRESS", "This worker already has an issuance in progress");
    throw e;
  }
}

/**
 * Unpins the objects of a preparation attempt that produced no issuance. Each upload is freshly encrypted
 * (random file key and IV), so its CID is unique to the attempt; as a safeguard a CID still referenced by
 * any issuance row (JSON or PDF) is kept anyway. A failed unpin never replaces the original error: it is
 * logged with the CID only (public, no plaintext) and the ciphertext stays pinned without a DB record, to be
 * removed by hand. Retrying the preparation is unaffected (it uploads new objects).
 */
async function discardUploads(deps: Pick<CredentialDeps, "db" | "ipfs" | "log">, cids: readonly string[], applicationId: number) {
  for (const cid of cids) {
    try {
      const referenced = await deps.db.credentialIssuance.count({ where: { OR: [{ jsonCid: cid }, { pdfCid: cid }] } });
      if (referenced > 0) continue;
      await deps.ipfs.unpin(cid);
    } catch (e) {
      deps.log("unpinning an unused preparation upload failed; remove it manually", { applicationId, cid, error: (e as Error).message });
    }
  }
}

// ------------------------------------------------------------------------------------------ consent

/** EIP-712 consent value for an issuance at the owner's current nonce. */
export function consentValue(i: Pick<CredentialIssuance, "owner" | "tokenId" | "targetVersion" | "jsonHash" | "jsonCid" | "months" | "deadline">, policyHash: string, nonce: bigint) {
  return {
    owner: i.owner,
    tokenId: i.tokenId === null ? 0n : BigInt(i.tokenId),
    targetVersion: BigInt(i.targetVersion),
    jsonHash: i.jsonHash,
    cidHash: keccak256(new TextEncoder().encode(i.jsonCid)),
    months: BigInt(i.months ?? "0"),
    policyHash,
    nonce,
    deadline: i.deadline,
  };
}

/**
 * The worker's consent. `jsonHash` must be the hash the worker computed from the decrypted IPFS JSON (the
 * API never sends it before consent) and `pdfProof` = SHA-256(decrypted PDF || proofNonce).
 */
export async function acceptConsent(
  deps: CredentialDeps,
  workerId: number,
  issuanceId: number,
  body: { jsonHash: string; pdfProof: string; signature: string },
): Promise<void> {
  const { db, career } = deps;
  const i = await db.credentialIssuance.findUnique({ where: { id: issuanceId }, include: { application: { include: { evidence: true } } } });
  if (i === null || i.workerId !== workerId) throw notFound();
  if (i.state !== "PREPARED") throw invalidState("This issuance is not waiting for consent");
  const [chain, chainTime, nonce] = await chainRead(() => Promise.all([onchainState(career, i.owner), career.latestBlockTime(), career.consentNonce(i.owner)]));
  if (chainTime > i.deadline) throw new AppError(409, "CONSENT_EXPIRED", "The consent period of this issuance has ended");
  if (chain.version !== i.baseVersion) {
    await finish(deps, i, "STALE", "on-chain version changed before consent");
    throw new AppError(409, "ISSUANCE_STALE", "The credential changed on-chain; this issuance has to be prepared again");
  }
  if (body.jsonHash.toLowerCase() !== i.jsonHash) throw new AppError(400, "DECRYPTION_CHECK_FAILED", "The JSON hash does not match the prepared credential");
  const evidence = i.application.evidence.find((e) => e.deletedAt === null);
  if (evidence === undefined || i.proofNonce === null) throw invalidState("The evidence of this issuance is no longer available");
  const pdf = new Uint8Array(await fs.readFile(deps.store.pathOf(evidence.storageName)));
  if (body.pdfProof.toLowerCase() !== (await pdfDecryptionProof(pdf, i.proofNonce))) {
    throw new AppError(400, "DECRYPTION_CHECK_FAILED", "The PDF decryption proof does not match");
  }
  const domain = domainFor(CONSENT_DOMAIN, career.chainId, career.address);
  let signer = "";
  try {
    signer = verifyTypedData(domain, CONSENT_TYPES, consentValue(i, career.policyHash, nonce), body.signature);
  } catch {
    // malformed signature
  }
  if (!same(signer, i.owner)) throw new AppError(400, "INVALID_CONSENT_SIGNATURE", "The consent signature is not the worker wallet's signature for this issuance");
  const done = await db.credentialIssuance.updateMany({
    where: { id: i.id, state: "PREPARED" },
    data: { state: "CONSENTED", consentSignature: body.signature, consentedAt: new Date(deps.now()) },
  });
  if (done.count !== 1) throw invalidState("This issuance is not waiting for consent");
}

// ------------------------------------------------------------------------------------------ submit

export async function markSubmitted(deps: CoreDeps, issuanceId: number, txHash: string): Promise<CredentialIssuance> {
  const done = await deps.db.credentialIssuance.updateMany({
    where: { id: issuanceId, state: "CONSENTED" },
    data: { state: "SUBMITTED", txHash: txHash.toLowerCase(), submittedAt: new Date(deps.now()), note: null },
  });
  if (done.count !== 1) {
    if ((await deps.db.credentialIssuance.count({ where: { id: issuanceId } })) === 0) throw notFound();
    throw invalidState("Only a consented issuance can be submitted");
  }
  return reconcileIssuance(deps, issuanceId);
}

// ------------------------------------------------------------------------------------------ reconcile

/** Moves an open issuance to a terminal state (activeWorkerId cleared). Conditional: no-op if it moved on. */
async function finish(deps: CoreDeps, i: CredentialIssuance, state: "STALE" | "EXPIRED", note: string) {
  const done = await deps.db.credentialIssuance.updateMany({
    where: { id: i.id, state: { in: [...ACTIVE_STATES] } },
    data: { state, activeWorkerId: null, note },
  });
  if (done.count === 1) await unpinIssuance(deps, i.id);
}

async function unpinIssuance(deps: CoreDeps, id: number) {
  const i = await deps.db.credentialIssuance.findUniqueOrThrow({ where: { id } });
  if (i.unpinnedAt !== null) return;
  // the same PDF object is never shared between issuances (new file key per issuance)
  await deps.ipfs.unpin(i.jsonCid);
  await deps.ipfs.unpin(i.pdfCid);
  await deps.db.credentialIssuance.update({ where: { id }, data: { unpinnedAt: new Date(deps.now()) } });
}

async function confirm(deps: CoreDeps, i: CredentialIssuance, reg: { txHash: string; blockNumber: number; tokenId: bigint }) {
  const done = await deps.db.credentialIssuance.updateMany({
    where: { id: i.id, state: { in: [...ACTIVE_STATES] } },
    data: {
      state: "CONFIRMED",
      activeWorkerId: null,
      tokenId: reg.tokenId.toString(),
      txHash: reg.txHash.toLowerCase(),
      confirmedAt: new Date(deps.now()),
      confirmedBlock: reg.blockNumber,
      note: null,
    },
  });
  if (done.count === 1) await purgeIssuance(deps, i.id);
}

/**
 * Re-reads the chain for one issuance and applies the state rules above. Safe to call any time and
 * repeatedly (all transitions are conditional). Returns the issuance as stored afterwards.
 */
export async function reconcileIssuance(deps: CoreDeps, issuanceId: number): Promise<CredentialIssuance> {
  const { db, career } = deps;
  let i = await db.credentialIssuance.findUnique({ where: { id: issuanceId } });
  if (i === null) throw notFound();
  if (i.state === "CONFIRMED" && i.purgedAt === null) await purgeIssuance(deps, i.id); // retry after a crash
  if (!(ACTIVE_STATES as readonly string[]).includes(i.state)) return db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });

  const matches = (r: { version: number; jsonHash: string }) => r.version === i!.targetVersion && r.jsonHash === i!.jsonHash;

  // 1. the reported transaction
  if (i.txHash !== null) {
    const receipt = await chainRead(() => career.receipt(i!.txHash!));
    if (receipt !== null) {
      const reg = receipt.status === 1 ? receipt.registrations.find(matches) : undefined;
      if (reg !== undefined) {
        if (receipt.confirmations >= deps.confirmations) await confirm(deps, i, reg);
        return db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });
      }
      // reverted, or a transaction that does not register this credential: back to CONSENTED (no re-send)
      await db.credentialIssuance.updateMany({
        where: { id: i.id, state: "SUBMITTED", txHash: i.txHash },
        data: { state: "CONSENTED", txHash: null, note: receipt.status === 1 ? `tx ${i.txHash} has no registration of this credential` : `tx ${i.txHash} reverted` },
      });
      i = await db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });
    }
  }

  // 2. registered by any transaction (unreported hash, restart)
  const registrations = await chainRead(() => career.registrations(i!.owner));
  const reg = registrations.find(matches);
  if (reg !== undefined) {
    const receipt = await chainRead(() => career.receipt(reg.txHash));
    if (receipt !== null && receipt.status === 1 && receipt.confirmations >= deps.confirmations) await confirm(deps, i, reg);
    return db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });
  }
  // 3. not registered (a reported but unmined transaction can no longer succeed once the version moved
  //    or the deadline passed: the contract checks both)
  const [chain, chainTime] = await chainRead(() => Promise.all([onchainState(career, i!.owner), career.latestBlockTime()]));
  if (chain.version !== i.baseVersion) await finish(deps, i, "STALE", `on-chain version ${chain.version}, issuance built on ${i.baseVersion}`);
  else if (chainTime > i.deadline) await finish(deps, i, "EXPIRED", "consent deadline passed without registration");
  return db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });
}

// ------------------------------------------------------------------------------------------ purge

/**
 * After CONFIRMED: deletes the application's temporary data (evidence original, careers, subject name,
 * plaintext JSON, proof nonce, months) and unpins the worker's previous confirmed version. Idempotent.
 */
export async function purgeIssuance(deps: CoreDeps, issuanceId: number) {
  const { db } = deps;
  const i = await db.credentialIssuance.findUniqueOrThrow({ where: { id: issuanceId } });
  if (i.state !== "CONFIRMED") throw new Error(`purge of a ${i.state} issuance refused`);
  const now = new Date(deps.now());
  await db.$transaction(async (tx) => {
    await markEvidenceDeleted(tx, { careerApplicationId: { in: [i.applicationId] } }, now);
    await tx.careerItem.deleteMany({ where: { applicationId: i.applicationId } });
    await tx.careerApplication.updateMany({ where: { id: i.applicationId, purgedAt: null }, data: { subjectName: null, purgedAt: now } });
    await tx.credentialIssuance.updateMany({
      where: { id: i.id, purgedAt: null },
      data: { jsonPlain: null, proofNonce: null, months: null, purgedAt: now },
    });
  });
  await purgeDeletedEvidence(db, deps.store, deps.log, { careerApplicationId: { in: [i.applicationId] } }, deps.now);
  const previous = await db.credentialIssuance.findMany({
    where: { workerId: i.workerId, state: "CONFIRMED", targetVersion: { lt: i.targetVersion }, unpinnedAt: null },
  });
  for (const p of previous) await unpinIssuance(deps, p.id);
}

/** Purges the temporary data of a rejected / cancelled / long-unissued application (no issuance confirmed). */
export async function purgeApplication(deps: Pick<CoreDeps, "db" | "now">, applicationId: number, tx?: Parameters<Parameters<CoreDeps["db"]["$transaction"]>[0]>[0]) {
  const now = new Date(deps.now());
  const run = async (t: NonNullable<typeof tx>) => {
    await markEvidenceDeleted(t, { careerApplicationId: { in: [applicationId] } }, now);
    await t.careerItem.deleteMany({ where: { applicationId } });
    await t.careerApplication.updateMany({ where: { id: applicationId, purgedAt: null }, data: { subjectName: null, purgedAt: now } });
  };
  if (tx !== undefined) await run(tx);
  else await deps.db.$transaction(run);
}

/** Startup / periodic job: reconcile open issuances, retry purges, expire long-unissued approvals. */
export async function reconcileAll(deps: CoreDeps): Promise<void> {
  const open = await deps.db.credentialIssuance.findMany({
    where: { OR: [{ state: { in: [...ACTIVE_STATES] } }, { state: "CONFIRMED", purgedAt: null }] },
    select: { id: true },
  });
  for (const { id } of open) {
    try {
      await reconcileIssuance(deps, id);
    } catch (e) {
      deps.log("issuance reconcile failed (will retry)", { issuanceId: id, error: (e as Error).message });
    }
  }
  const cutoff = new Date(deps.now() - deps.approvedRetentionDays * 86_400_000);
  const stale = await deps.db.careerApplication.findMany({
    where: {
      status: "APPROVED",
      purgedAt: null,
      reviewedAt: { lt: cutoff },
      issuances: { none: { state: { in: [...ACTIVE_STATES, "CONFIRMED"] } } },
    },
    select: { id: true },
  });
  for (const { id } of stale) {
    await purgeApplication(deps, id);
    await purgeDeletedEvidence(deps.db, deps.store, deps.log, { careerApplicationId: { in: [id] } }, deps.now);
  }
}

/** Worker / admin view of an issuance. jsonHash is withheld from the worker until consent. */
export function issuanceView(i: CredentialIssuance, career: Pick<CareerChain, "address" | "chainId" | "policyHash">, forWorker: boolean) {
  const hideHash = forWorker && i.state === "PREPARED";
  return {
    id: i.id,
    applicationId: i.applicationId,
    state: i.state,
    kind: i.baseVersion === 0 ? "ISSUE" : "UPDATE",
    owner: i.owner,
    tokenId: i.tokenId,
    baseVersion: i.baseVersion,
    targetVersion: i.targetVersion,
    jsonCid: i.jsonCid,
    pdfCid: i.pdfCid,
    jsonHash: hideHash ? null : i.jsonHash,
    months: i.months === null ? null : { packed: i.months, byCategory: decodeMonths(BigInt(i.months)) },
    proofNonce: forWorker && i.state === "PREPARED" ? i.proofNonce : null,
    deadline: i.deadline.toString(),
    consentedAt: i.consentedAt?.toISOString() ?? null,
    txHash: i.txHash,
    confirmedAt: i.confirmedAt?.toISOString() ?? null,
    confirmedBlock: i.confirmedBlock,
    purgedAt: i.purgedAt?.toISOString() ?? null,
    unpinnedAt: i.unpinnedAt?.toISOString() ?? null,
    note: i.note,
    contract: { address: career.address, chainId: career.chainId, policyHash: career.policyHash, domain: CONSENT_DOMAIN },
    createdAt: i.createdAt.toISOString(),
  };
}

/** Transaction parameters for the admin (CONSENTED issuances). */
export function txParams(i: CredentialIssuance) {
  if (i.state !== "CONSENTED" && i.state !== "SUBMITTED") return null;
  return {
    function: i.baseVersion === 0 ? "issue" : "update",
    owner: i.owner,
    tokenId: i.tokenId,
    expectedVersion: i.baseVersion,
    jsonHash: i.jsonHash,
    jsonCid: i.jsonCid,
    months: i.months,
    deadline: i.deadline.toString(),
    signature: i.consentSignature,
  };
}
