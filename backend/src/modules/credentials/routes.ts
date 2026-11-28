/**
 * Career credential MVP routes (DECISIONS.md §15).
 *
 * Worker (WORKER + linked wallet):
 *   GET  /encryption-key                    registered public key (or null) and `previous` for the next message
 *   PUT  /encryption-key                    { publicKey (base64url, 65-byte P-256), signature } signed with the
 *                                           linked wallet over encryptionKeyMessage() bound to the current
 *                                           registration (older signatures cannot be replayed); refused
 *                                           during an issuance
 *   POST /career-applications               multipart: document = exactly one PDF with the whole work history
 *   GET  /career-applications               own applications
 *   POST /career-applications/:id/cancel    PENDING only
 *   GET  /credentials/issuances             own issuances (jsonHash withheld until consent)
 *   POST /credentials/issuances/:id/consent { jsonHash, pdfProof, signature }
 * Admin (ADMIN):
 *   GET  /admin/career-applications?status=
 *   GET  /admin/career-applications/:id
 *   PUT  /admin/career-applications/:id/items  { subjectName, items: [...], confirmCrossCategory? }
 *   POST /admin/career-applications/:id/approve   -> { application, issuance | null, preparation } (also prepares)
 *   POST /admin/career-applications/:id/reject { reason }
 *   POST /admin/career-applications/:id/extract  -> { draft } (read only: no DB write, file or log; PENDING only)
 *   POST /admin/credentials/issuances          { applicationId }   (linked wallet = CareerSBT owner; retry after approval)
 *   GET  /admin/credentials/issuances?state=
 *   POST /admin/credentials/issuances/:id/submitted { txHash }     (linked wallet = CareerSBT owner)
 *   POST /admin/credentials/issuances/:id/reconcile
 * Public:
 *   GET  /ipfs/:cid                          encrypted objects of the memory store (development gateway)
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { Router } from "express";
import { getAddress, keccak256, verifyMessage } from "ethers";
import { z } from "zod";
import { crossCategoryMonths, currentKstMonth, normalizeCareers } from "../../../../shared/career/credential.js";
import { fromBase64Url, importPublicKey } from "../../../../shared/career/container.js";
import { encryptionKeyMessage, NO_PREVIOUS_KEY } from "../../../../shared/career/typed-data.js";
import { currentUser, requireAuth, requireRole, requireWallet } from "../../auth/middleware.js";
import type { CareerApplication, CareerItem, EvidenceFile } from "../../generated/prisma/client.ts";
import { rateLimited } from "../../auth/routes.js";
import { AppError } from "../../http/errors.js";
import { purgeDeletedEvidence } from "../../storage/deletion.js";
import { isCid } from "../../storage/ipfs.js";
import { evidenceView, idParam, invalidState, iso, isUniqueViolation, limitUploads, notFound, parse, reasonBody, text } from "../common.js";
import { extractCareerDraft } from "./extract/index.js";
import { formatBusinessNumber } from "../workplaces/business-number.js";
import {
  ACTIVE_STATES,
  acceptConsent,
  assertCareerOwner,
  type CredentialDeps,
  issuanceView,
  markSubmitted,
  prepareIssuance,
  purgeApplication,
  reconcileIssuance,
  txParams,
} from "./service.js";

const hex = (bytes: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`), `must be 0x + ${bytes * 2} hex digits`);
const keyBody = z.object({ publicKey: z.string().max(200), signature: hex(65) });
const itemsBody = z.object({
  subjectName: text(100),
  items: z
    .array(
      z.object({
        workplaceName: z.string(),
        businessNumber: z.string().optional(),
        workCategoryCode: z.union([z.number(), z.string()]),
        jobTitle: z.string().optional(),
        verifiedMonths: z.array(z.string()).max(600),
      }),
    )
    .min(1)
    .max(100),
  confirmCrossCategory: z.boolean().optional(),
});
const consentBody = z.object({ jsonHash: hex(32), pdfProof: hex(32), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).max(200) });
const applicationStatus = z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED", "ALL"]).default("PENDING") });
const issuanceState = z.object({ state: z.enum([...ACTIVE_STATES, "CONFIRMED", "STALE", "EXPIRED", "ALL"]).default("ALL") });
const prepareBody = z.object({ applicationId: z.number().int().positive() });
const txBody = z.object({ txHash: hex(32) });

type ApplicationRow = CareerApplication & { items: CareerItem[]; evidence: EvidenceFile[] };
const withRelations = { items: { orderBy: { position: "asc" as const } }, evidence: { orderBy: { id: "asc" as const } } };

function applicationView(a: ApplicationRow) {
  return {
    id: a.id,
    workerId: a.workerId,
    status: a.status,
    subjectName: a.subjectName,
    items: a.items.map((i) => ({
      position: i.position,
      workplaceName: i.workplaceName,
      businessNumber: i.businessNumber === null ? null : formatBusinessNumber(i.businessNumber),
      workCategoryCode: i.workCategoryCode,
      jobTitle: i.jobTitle,
      verifiedMonths: i.verifiedMonths.split(","),
    })),
    evidence: a.evidence.map(evidenceView),
    createdAt: a.createdAt.toISOString(),
    reviewedAt: iso(a.reviewedAt),
    rejectReason: a.rejectReason,
    cancelledAt: iso(a.cancelledAt),
    purgedAt: iso(a.purgedAt),
  };
}

export function credentialRoutes(deps: CredentialDeps) {
  const { db, store, career } = deps;
  const router = Router();
  const auth = requireAuth(deps);
  const worker = [auth, requireRole("WORKER"), requireWallet()];
  const admin = [auth, requireRole("ADMIN")];
  const load = async (id: number) => applicationView(await db.careerApplication.findUniqueOrThrow({ where: { id }, include: withRelations }));
  const purgeFiles = (id: number) => purgeDeletedEvidence(db, store, deps.log, { careerApplicationId: { in: [id] } }, deps.now);

  // ---------------------------------------------------------------------------------- encryption key
  const keyView = (key: { publicKey: string; signature: string; createdAt: Date; updatedAt: Date } | null) => ({
    key: key && { publicKey: key.publicKey, createdAt: key.createdAt.toISOString(), updatedAt: key.updatedAt.toISOString() },
    /** value of "Previous registration" for the next registration message */
    previous: key === null ? NO_PREVIOUS_KEY : keccak256(key.signature),
  });

  router.get("/encryption-key", ...worker, async (_req, res) => {
    res.json(keyView(await db.encryptionKey.findUnique({ where: { userId: currentUser(res).id } })));
  });

  // Registering or replacing the key only changes this row: it never touches CareerSBT (credentials stay as
  // they are on-chain) nor the files of earlier issuances, which stay encrypted to the earlier key.
  router.put("/encryption-key", ...worker, async (req, res) => {
    const user = currentUser(res);
    const { publicKey, signature } = parse(keyBody, req.body);
    try {
      await importPublicKey(fromBase64Url(publicKey));
    } catch {
      throw new AppError(400, "INVALID_PUBLIC_KEY", "publicKey must be a 65-byte uncompressed P-256 key in base64url");
    }
    const current = await db.encryptionKey.findUnique({ where: { userId: user.id } });
    const previous = keyView(current).previous;
    const message = encryptionKeyMessage({ chainId: career.chainId, contract: career.address, userId: user.id, wallet: user.walletAddress!, publicKey, previous });
    let signer = "";
    try {
      signer = verifyMessage(message, signature);
    } catch {
      // malformed signature
    }
    if (signer === "" || getAddress(signer) !== getAddress(user.walletAddress!)) {
      // also an older signature (signed against an earlier registration) and a replay of the current one
      throw new AppError(400, "INVALID_SIGNATURE", "The signature is not the linked wallet's signature of the key registration message for the current registration");
    }
    if ((await db.credentialIssuance.count({ where: { workerId: user.id, state: { in: [...ACTIVE_STATES] } } })) > 0) {
      throw new AppError(409, "ISSUANCE_IN_PROGRESS", "The key cannot be changed while an issuance is in progress");
    }
    const changed = () => new AppError(409, "KEY_CHANGED", "The registration changed meanwhile; sign the new message");
    if (current === null) {
      try {
        await db.encryptionKey.create({ data: { userId: user.id, publicKey, signature } });
      } catch (e) {
        if (isUniqueViolation(e)) throw changed();
        throw e;
      }
    } else {
      // compare-and-set on the signature the message was built from
      const done = await db.encryptionKey.updateMany({ where: { userId: user.id, signature: current.signature }, data: { publicKey, signature } });
      if (done.count !== 1) throw changed();
    }
    res.json(keyView(await db.encryptionKey.findUniqueOrThrow({ where: { userId: user.id } })));
  });

  // ---------------------------------------------------------------------------------- applications
  router.post("/career-applications", ...worker, limitUploads(deps.uploadLimit), async (req, res) => {
    const user = currentUser(res);
    const upload = await store.receive(req, res, { field: "document", min: 1, max: 1 });
    try {
      const stored = await upload.promote({ pdfOnly: true });
      let created;
      try {
        created = await db.careerApplication.create({
          data: { workerId: user.id, pendingWorkerId: user.id, evidence: { create: stored.map((f) => ({ ...f, ownerId: user.id })) } },
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError(409, "APPLICATION_PENDING", "You already have an application waiting for review");
        throw e;
      }
      upload.commit();
      res.status(201).json({ application: await load(created.id) });
    } finally {
      await upload.cleanup();
    }
  });

  router.get("/career-applications", ...worker, async (_req, res) => {
    const rows = await db.careerApplication.findMany({ where: { workerId: currentUser(res).id }, include: withRelations, orderBy: { id: "asc" } });
    res.json({ applications: rows.map(applicationView) });
  });

  router.post("/career-applications/:id/cancel", ...worker, async (req, res) => {
    const user = currentUser(res);
    const id = idParam(req);
    await db.$transaction(async (tx) => {
      const done = await tx.careerApplication.updateMany({
        where: { id, workerId: user.id, status: "PENDING" },
        data: { status: "CANCELLED", pendingWorkerId: null, cancelledAt: new Date(deps.now()) },
      });
      if (done.count !== 1) {
        if ((await tx.careerApplication.count({ where: { id, workerId: user.id } })) === 0) throw notFound();
        throw invalidState("Only an application waiting for review can be cancelled");
      }
      await purgeApplication(deps, id, tx);
    });
    await purgeFiles(id);
    res.json({ application: await load(id) });
  });

  router.get("/credentials/issuances", ...worker, async (_req, res) => {
    const rows = await db.credentialIssuance.findMany({ where: { workerId: currentUser(res).id }, orderBy: { id: "asc" } });
    res.json({ issuances: rows.map((i) => issuanceView(i, career, true)) });
  });

  router.post("/credentials/issuances/:id/consent", ...worker, async (req, res) => {
    const user = currentUser(res);
    const id = idParam(req);
    await acceptConsent(deps, user.id, id, parse(consentBody, req.body));
    res.json({ issuance: issuanceView(await db.credentialIssuance.findUniqueOrThrow({ where: { id } }), career, true) });
  });

  // ---------------------------------------------------------------------------------- admin review
  router.get("/admin/career-applications", ...admin, async (req, res) => {
    const { status } = parse(applicationStatus, req.query);
    const rows = await db.careerApplication.findMany({
      where: status === "ALL" ? {} : { status },
      include: { ...withRelations, worker: true },
      orderBy: { id: "asc" },
    });
    res.json({
      applications: rows.map((a) => ({ ...applicationView(a), worker: { id: a.worker.id, email: a.worker.email, walletAddress: a.worker.walletAddress } })),
    });
  });

  router.get("/admin/career-applications/:id", ...admin, async (req, res) => {
    const a = await db.careerApplication.findUnique({ where: { id: idParam(req) }, include: { ...withRelations, worker: true, issuances: { orderBy: { id: "asc" } } } });
    if (a === null) throw notFound();
    res.json({
      application: { ...applicationView(a), worker: { id: a.worker.id, email: a.worker.email, walletAddress: a.worker.walletAddress } },
      issuances: a.issuances.map((i) => issuanceView(i, career, false)),
    });
  });

  router.put("/admin/career-applications/:id/items", ...admin, async (req, res) => {
    const id = idParam(req);
    const body = parse(itemsBody, req.body);
    let entries;
    try {
      entries = normalizeCareers(body.items as never, currentKstMonth(deps.now()));
    } catch (e) {
      throw new AppError(400, "VALIDATION_ERROR", `Invalid request: ${(e as Error).message}`);
    }
    const cross = crossCategoryMonths(entries);
    if (cross.length > 0 && body.confirmCrossCategory !== true) {
      throw new AppError(
        409,
        "CATEGORY_CONFIRMATION_REQUIRED",
        `The same workplace and month appear under more than one work category (${cross.join(", ")}); save with confirmCrossCategory: true only if the evidence shows each category`,
      );
    }
    await db.$transaction(async (tx) => {
      const app = await tx.careerApplication.updateMany({ where: { id, status: "PENDING" }, data: { subjectName: body.subjectName.normalize("NFC") } });
      if (app.count !== 1) {
        if ((await tx.careerApplication.count({ where: { id } })) === 0) throw notFound();
        throw invalidState("Careers can only be entered while the application waits for review");
      }
      await tx.careerItem.deleteMany({ where: { applicationId: id } });
      await tx.careerItem.createMany({
        data: entries.map((e, i) => ({
          applicationId: id,
          position: i + 1,
          workplaceName: e.workplaceName,
          businessNumber: e.businessNumber ?? null,
          workCategoryCode: Number(e.workCategoryCode),
          jobTitle: e.jobTitle ?? null,
          verifiedMonths: e.verifiedMonths,
        })),
      });
    });
    res.json({ application: await load(id) });
  });

  router.post("/admin/career-applications/:id/approve", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const id = idParam(req);
    await db.$transaction(async (tx) => {
      const a = await tx.careerApplication.findUnique({ where: { id }, include: { items: true } });
      if (a === null) throw notFound();
      if (a.items.length === 0 || a.subjectName === null) throw invalidState("Enter the subject name and at least one career before approving");
      try {
        // months entered earlier must still not be in the future
        normalizeCareers(
          a.items.map((i) => ({ workplaceName: i.workplaceName, workCategoryCode: i.workCategoryCode, verifiedMonths: i.verifiedMonths.split(",") })),
          currentKstMonth(deps.now()),
        );
      } catch (e) {
        throw new AppError(400, "VALIDATION_ERROR", `Invalid careers: ${(e as Error).message}`);
      }
      const done = await tx.careerApplication.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "APPROVED", pendingWorkerId: null, reviewedById: reviewer.id, reviewedAt: new Date(deps.now()) },
      });
      if (done.count !== 1) throw invalidState("Only an application waiting for review can be approved");
    });
    // the approval is committed above; preparing the issuance is a separate step that may fail on its own
    const preparation = await prepareAfterApproval(id, reviewer.walletAddress);
    res.json({ application: await load(id), ...preparation });
  });

  router.post("/admin/career-applications/:id/reject", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const id = idParam(req);
    const { reason } = parse(reasonBody, req.body);
    await db.$transaction(async (tx) => {
      const done = await tx.careerApplication.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "REJECTED", pendingWorkerId: null, reviewedById: reviewer.id, reviewedAt: new Date(deps.now()), rejectReason: reason },
      });
      if (done.count !== 1) {
        if ((await tx.careerApplication.count({ where: { id } })) === 0) throw notFound();
        throw invalidState("Only an application waiting for review can be rejected");
      }
      await purgeApplication(deps, id, tx);
    });
    await purgeFiles(id);
    res.json({ application: await load(id) });
  });

  /**
   * Approval prepares the issuance right away (DECISIONS.md §15.6, 2026-11-29) with the same checks as
   * POST /admin/credentials/issuances: CareerSBT owner wallet, APPROVED and unpurged, encryption key, one
   * active issuance per worker (unique activeWorkerId; uploads of a losing attempt are unpinned). A failure
   * leaves the approval in place and is reported; the admin retries with POST /admin/credentials/issuances.
   */
  async function prepareAfterApproval(applicationId: number, wallet: string | null) {
    try {
      await assertCareerOwner(deps, wallet);
      const i = await prepareIssuance(deps, applicationId);
      return { issuance: issuanceView(i, career, false), preparation: { prepared: true as const } };
    } catch (e) {
      if (e instanceof AppError) return { issuance: null, preparation: { prepared: false as const, code: e.code, message: e.message } };
      // unexpected errors (IPFS service, node): logged here, generic message to the client
      deps.log("issuance preparation after approval failed", { applicationId, error: (e as Error).message });
      return { issuance: null, preparation: { prepared: false as const, code: "PREPARATION_FAILED", message: "Preparing the issuance failed; try again" } };
    }
  }

  /**
   * Career extraction (admin review aid, 2026-11-29): reads the application's evidence PDF in memory and
   * returns draft careers for the form. Read only: no database write, no file, nothing about the document
   * in the logs, no status change. Only workplace names that pass the personal-data check go to the LLM.
   */
  router.post("/admin/career-applications/:id/extract", ...admin, async (req, res) => {
    const id = idParam(req);
    const ex = deps.extraction;
    if (ex === undefined) throw new AppError(503, "EXTRACTION_UNAVAILABLE", "Career extraction is not configured");
    const wait = ex.limit.hit(`user:${currentUser(res).id}`);
    if (wait > 0) rateLimited(res, wait);
    const a = await db.careerApplication.findUnique({ where: { id }, include: { evidence: true } });
    if (a === null) throw notFound();
    if (a.status !== "PENDING") throw invalidState("Only an application waiting for review can be extracted");
    const file = a.evidence.find((e) => e.deletedAt === null);
    if (file === undefined) throw new AppError(410, "FILE_DELETED", "The evidence file was deleted");
    try {
      const bytes = new Uint8Array(await fs.readFile(store.pathOf(file.storageName)));
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256.toLowerCase()) {
        throw new AppError(500, "EVIDENCE_INTEGRITY", "The stored evidence file does not match its recorded SHA-256");
      }
      const draft = await extractCareerDraft(bytes, ex);
      res.setHeader("Cache-Control", "no-store");
      res.json({ draft });
    } catch (e) {
      if (e instanceof AppError) throw e;
      // the error may quote document text: log its kind only
      deps.log("career extraction failed", { applicationId: id, error: (e as { name?: string })?.name ?? "Error" });
      throw new AppError(500, "EXTRACTION_FAILED", "The evidence could not be analysed");
    }
  });

  // ---------------------------------------------------------------------------------- admin issuance
  router.post("/admin/credentials/issuances", ...admin, async (req, res) => {
    await assertCareerOwner(deps, currentUser(res).walletAddress);
    const { applicationId } = parse(prepareBody, req.body);
    const i = await prepareIssuance(deps, applicationId);
    res.status(201).json({ issuance: issuanceView(i, career, false) });
  });

  router.get("/admin/credentials/issuances", ...admin, async (req, res) => {
    const { state } = parse(issuanceState, req.query);
    const rows = await db.credentialIssuance.findMany({ where: state === "ALL" ? {} : { state }, orderBy: { id: "asc" } });
    res.json({ issuances: rows.map((i) => ({ ...issuanceView(i, career, false), tx: txParams(i) })) });
  });

  router.post("/admin/credentials/issuances/:id/submitted", ...admin, async (req, res) => {
    await assertCareerOwner(deps, currentUser(res).walletAddress);
    const { txHash } = parse(txBody, req.body);
    const i = await markSubmitted(deps, idParam(req), txHash);
    res.json({ issuance: { ...issuanceView(i, career, false), tx: txParams(i) } });
  });

  router.post("/admin/credentials/issuances/:id/reconcile", ...admin, async (req, res) => {
    const i = await reconcileIssuance(deps, idParam(req));
    res.json({ issuance: { ...issuanceView(i, career, false), tx: txParams(i) } });
  });

  // ---------------------------------------------------------------------------------- dev gateway
  router.get("/ipfs/:cid", async (req, res) => {
    const cid = req.params.cid;
    if (typeof cid !== "string" || !isCid(cid)) throw notFound();
    const bytes = await deps.ipfs.get(cid);
    if (bytes === null) throw notFound();
    res.set({ "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable" });
    res.send(Buffer.from(bytes));
  });

  return router;
}
