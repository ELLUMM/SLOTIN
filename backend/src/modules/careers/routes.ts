/**
 * External (off-SlotIn) careers (stage 9): submission with evidence and admin review.
 *
 * Worker (WORKER role + linked wallet):
 *   POST /careers               multipart: workplaceName, businessNumber, workCategoryCode, startDate,
 *                               endDate (KST dates, both included, end <= today), documents (1-5 files)
 *   GET  /careers               own submissions
 *   GET  /careers/summary       months per work category from APPROVED submissions (with recognised days)
 *   POST /careers/:id/cancel    cancel a PENDING submission
 * Admin (ADMIN role):
 *   GET  /admin/careers?status=            review queue (default PENDING)
 *   POST /admin/careers/:id/approve        { confirmDistinctCategory?: true } (D9, see below)
 *   POST /admin/careers/:id/reject         { reason }
 *   POST /admin/careers/:id/revoke         { reason }
 *
 * APPROVED only means that an admin reviewed the evidence and approved it. It is not a final career
 * certification: a blockchain-based credential (issuance, validity, revocation) is designed after stage 9
 * and hiring conditions will be checked against it. Submissions are never edited (re-apply = new row);
 * there is no business authenticity lookup: workplaces are told apart by the business number only.
 *
 * D9: a worker may hold approved careers at the same business number in different work categories only
 * when the evidence shows each category. Approving a career that adds a new category at a business number
 * where the worker already has approved careers in another category needs confirmDistinctCategory: true,
 * otherwise 409 CATEGORY_CONFIRMATION_REQUIRED lists the approved careers in the other categories.
 * Further periods in a category already approved at that number need no confirmation.
 */
import { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth, requireRole, requireWallet } from "../../auth/middleware.js";
import type { ExternalCareer, EvidenceFile } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { markEvidenceDeleted, purgeDeletedEvidence } from "../../storage/deletion.js";
import {
  businessNumber,
  evidenceView,
  idParam,
  invalidState,
  iso,
  limitUploads,
  notFound,
  parse,
  reasonBody,
  type ReviewDeps,
  text,
  workCategoryCode,
} from "../common.js";
import { formatBusinessNumber } from "../workplaces/business-number.js";
import { dayNumber, todayKst } from "./dates.js";
import { careerMonths } from "./months.js";

const calendarDate = z.string().refine((s) => dayNumber(s) !== null, "must be a date YYYY-MM-DD");
const newCareer = z.object({
  workplaceName: text(100),
  businessNumber,
  workCategoryCode,
  startDate: calendarDate,
  endDate: calendarDate,
});
const statusQuery = z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "ALL"]).default("PENDING") });
const approveBody = z.object({ confirmDistinctCategory: z.boolean().optional() });

export function careerView(c: ExternalCareer & { evidence: EvidenceFile[] }) {
  return {
    id: c.id,
    workerId: c.workerId,
    workplaceName: c.workplaceName,
    businessNumber: formatBusinessNumber(c.businessNumber),
    workCategoryCode: c.workCategoryCode,
    startDate: c.startDate,
    endDate: c.endDate,
    status: c.status,
    reviewStatus: c.status, // APPROVED = evidence reviewed and approved (not a certification)
    createdAt: c.createdAt.toISOString(),
    reviewedAt: iso(c.reviewedAt),
    rejectReason: c.rejectReason,
    revokedAt: iso(c.revokedAt),
    revokeReason: c.revokeReason,
    cancelledAt: iso(c.cancelledAt),
    evidence: c.evidence.map(evidenceView),
  };
}

const withEvidence = { evidence: { orderBy: { id: "asc" as const } } };

export function careerRoutes(deps: ReviewDeps) {
  const { db, store } = deps;
  const router = Router();
  const auth = requireAuth(deps);
  const worker = [auth, requireRole("WORKER"), requireWallet()];
  const admin = [auth, requireRole("ADMIN")];
  const load = async (id: number) => careerView(await db.externalCareer.findUniqueOrThrow({ where: { id }, include: withEvidence }));
  const purge = (careerId: number) => purgeDeletedEvidence(db, store, deps.log, { careerId: { in: [careerId] } }, deps.now);

  router.post("/careers", ...worker, limitUploads(deps.uploadLimit), async (req, res) => {
    const user = currentUser(res);
    const upload = await store.receive(req, res, { field: "documents", min: 1, max: 5 });
    try {
      const fields = parse(newCareer, req.body);
      if (dayNumber(fields.startDate)! > dayNumber(fields.endDate)!) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid request: startDate: must not be after endDate");
      }
      if (dayNumber(fields.endDate)! > dayNumber(todayKst(deps.now()))!) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid request: endDate: must not be after today (Korea time); use the evidence's reference date");
      }
      const stored = await upload.promote();
      const created = await db.externalCareer.create({
        data: { workerId: user.id, ...fields, evidence: { create: stored.map((f) => ({ ...f, ownerId: user.id })) } },
      });
      upload.commit();
      res.status(201).json({ career: await load(created.id) });
    } finally {
      await upload.cleanup();
    }
  });

  router.get("/careers", ...worker, async (_req, res) => {
    const rows = await db.externalCareer.findMany({ where: { workerId: currentUser(res).id }, include: withEvidence, orderBy: { id: "asc" } });
    res.json({ careers: rows.map(careerView) });
  });

  router.get("/careers/summary", ...worker, async (_req, res) => {
    const approved = await db.externalCareer.findMany({ where: { workerId: currentUser(res).id, status: "APPROVED" } });
    res.json({
      basis: "APPROVED external career submissions (admin evidence review); not a certified career",
      categories: careerMonths(approved),
    });
  });

  router.post("/careers/:id/cancel", ...worker, async (req, res) => {
    const user = currentUser(res);
    const id = idParam(req);
    const now = new Date(deps.now());
    await db.$transaction(async (tx) => {
      const done = await tx.externalCareer.updateMany({ where: { id, workerId: user.id, status: "PENDING" }, data: { status: "CANCELLED", cancelledAt: now } });
      if (done.count !== 1) {
        if ((await tx.externalCareer.count({ where: { id, workerId: user.id } })) === 0) throw notFound();
        throw invalidState("Only a submission waiting for review can be cancelled");
      }
      await markEvidenceDeleted(tx, { careerId: { in: [id] } }, now);
    });
    await purge(id);
    res.json({ career: await load(id) });
  });

  // ------------------------------------------------------------------------------------------ admin
  router.get("/admin/careers", ...admin, async (req, res) => {
    const { status } = parse(statusQuery, req.query);
    const rows = await db.externalCareer.findMany({
      where: status === "ALL" ? {} : { status },
      include: { ...withEvidence, worker: true },
      orderBy: { id: "asc" },
    });
    res.json({
      careers: rows.map((c) => ({ ...careerView(c), worker: { id: c.worker.id, email: c.worker.email, walletAddress: c.worker.walletAddress } })),
    });
  });

  router.post("/admin/careers/:id/approve", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const id = idParam(req);
    const { confirmDistinctCategory } = parse(approveBody, req.body);
    const now = new Date(deps.now());
    await db.$transaction(async (tx) => {
      const done = await tx.externalCareer.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "APPROVED", reviewedById: reviewer.id, reviewedAt: now },
      });
      if (done.count !== 1) {
        if ((await tx.externalCareer.count({ where: { id } })) === 0) throw notFound();
        throw invalidState("Only a submission waiting for review can be approved");
      }
      // after the first write: concurrent approvals of the same worker are serialized here
      const career = await tx.externalCareer.findUniqueOrThrow({ where: { id } });
      const sameWorkplace = await tx.externalCareer.findMany({
        where: { workerId: career.workerId, businessNumber: career.businessNumber, status: "APPROVED", id: { not: id } },
        select: { id: true, workCategoryCode: true },
      });
      const conflicts = sameWorkplace.filter((c) => c.workCategoryCode !== career.workCategoryCode);
      const categoryIsNew = !sameWorkplace.some((c) => c.workCategoryCode === career.workCategoryCode);
      if (conflicts.length > 0 && categoryIsNew && confirmDistinctCategory !== true) {
        throw new AppError(
          409,
          "CATEGORY_CONFIRMATION_REQUIRED",
          `This worker has approved careers at the same business number in another work category (ids ${conflicts.map((c) => c.id).join(", ")}); approve only if the evidence shows each category, with confirmDistinctCategory: true`,
        );
      }
    });
    res.json({ career: await load(id) });
  });

  router.post("/admin/careers/:id/reject", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const id = idParam(req);
    const { reason } = parse(reasonBody, req.body);
    const now = new Date(deps.now());
    await db.$transaction(async (tx) => {
      const done = await tx.externalCareer.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "REJECTED", reviewedById: reviewer.id, reviewedAt: now, rejectReason: reason },
      });
      if (done.count !== 1) {
        if ((await tx.externalCareer.count({ where: { id } })) === 0) throw notFound();
        throw invalidState("Only a submission waiting for review can be rejected");
      }
      await markEvidenceDeleted(tx, { careerId: { in: [id] } }, now);
    });
    await purge(id);
    res.json({ career: await load(id) });
  });

  router.post("/admin/careers/:id/revoke", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const id = idParam(req);
    const { reason } = parse(reasonBody, req.body);
    const now = new Date(deps.now());
    await db.$transaction(async (tx) => {
      const done = await tx.externalCareer.updateMany({
        where: { id, status: "APPROVED" },
        data: { status: "REVOKED", revokedById: reviewer.id, revokedAt: now, revokeReason: reason },
      });
      if (done.count !== 1) {
        if ((await tx.externalCareer.count({ where: { id } })) === 0) throw notFound();
        throw invalidState("Only an approved career can be revoked");
      }
      await markEvidenceDeleted(tx, { careerId: { in: [id] } }, now);
    });
    await purge(id);
    res.json({ career: await load(id) });
  });

  return router;
}
