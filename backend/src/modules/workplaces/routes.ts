/**
 * Workplaces (stage 9): business verification and industry approval as one review per workplace.
 *
 * Employer (EMPLOYER role + linked wallet; no on-chain role needed to apply):
 *   POST /workplaces                                 new workplace + first submission (multipart, 1 file)
 *   GET  /workplaces                                 own workplaces
 *   GET  /workplaces/:id                             own workplace (admins: any) with its submission history
 *   POST /workplaces/:id/submissions                 re-review of an approved workplace or re-application
 *                                                    after rejection / revocation / cancellation (multipart)
 *   POST /workplaces/:id/submissions/:sid/cancel     cancel a PENDING submission
 * Admin (ADMIN role + linked wallet = current on-chain admin(), D6):
 *   GET  /admin/workplace-submissions?status=        review queue (default PENDING)
 *   POST /admin/workplace-submissions/:id/approve
 *   POST /admin/workplace-submissions/:id/reject     { reason }
 *   POST /admin/workplaces/:id/revoke                { reason } (the approved submission becomes REVOKED, a
 *                                                    PENDING one CANCELLED; the owner applies anew)
 *
 * Rules: one workplace per (account, business number) and the number never changes (D3); at most one
 * PENDING submission per workplace (unique pendingWorkplaceId); at most one approved workplace per
 * business number (unique approvedBusinessNumber); admins approve or reject but never edit. Status
 * changes are conditional updates inside one transaction. SQLite allows one writer at a time, so the
 * reads after a transaction's first write see the latest committed state.
 */
import { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth, requireRole, requireWallet } from "../../auth/middleware.js";
import { assertAdminWallet } from "../../chain/employer-roles.js";
import { AppError } from "../../http/errors.js";
import { markEvidenceDeleted, purgeDeletedEvidence } from "../../storage/deletion.js";
import {
  businessNumber,
  idParam,
  invalidState,
  isUniqueViolation,
  limitUploads,
  notFound,
  parse,
  reasonBody,
  type ReviewDeps,
  text,
  workCategoryCode,
} from "../common.js";
import { employerRoleStatus, loadWorkplace, submissionView, workplaceInclude, workplaceView } from "./service.js";

const details = z.object({ name: text(100), address: text(200), workCategoryCode });
const newWorkplace = details.extend({ businessNumber });
const statusQuery = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED", "ALL"]).default("PENDING"),
});

const numberTaken = () =>
  new AppError(409, "BUSINESS_NUMBER_TAKEN", "Another workplace with this business registration number is approved");
const pendingExists = () => new AppError(409, "PENDING_EXISTS", "This workplace already has a submission waiting for review");

export function workplaceRoutes(deps: ReviewDeps) {
  const { db, store } = deps;
  const router = Router();
  const auth = requireAuth(deps);
  const employer = [auth, requireRole("EMPLOYER"), requireWallet()];
  const purge = (submissionIds: number[]) =>
    purgeDeletedEvidence(db, store, deps.log, { workplaceSubmissionId: { in: submissionIds } }, deps.now);

  router.post("/workplaces", ...employer, limitUploads(deps.uploadLimit), async (req, res) => {
    const user = currentUser(res);
    const upload = await store.receive(req, res, { field: "document", min: 1, max: 1 });
    try {
      const fields = parse(newWorkplace, req.body);
      const stored = await upload.promote();
      const id = await db
        .$transaction(async (tx) => {
          const workplace = await tx.workplace.create({ data: { ownerId: user.id, businessNumber: fields.businessNumber } });
          if (await tx.workplace.findUnique({ where: { approvedBusinessNumber: fields.businessNumber } })) throw numberTaken();
          await tx.workplaceSubmission.create({
            data: {
              workplaceId: workplace.id,
              pendingWorkplaceId: workplace.id,
              name: fields.name,
              address: fields.address,
              workCategoryCode: fields.workCategoryCode,
              evidence: { create: stored.map((f) => ({ ...f, ownerId: user.id })) },
            },
          });
          return workplace.id;
        })
        .catch((e: unknown) => {
          if (isUniqueViolation(e)) {
            throw new AppError(409, "WORKPLACE_EXISTS", "You already registered a workplace with this business registration number; submit to it instead");
          }
          throw e;
        });
      upload.commit();
      res.status(201).json({ workplace: workplaceView((await loadWorkplace(db, id))!) });
    } finally {
      await upload.cleanup();
    }
  });

  router.get("/workplaces", ...employer, async (_req, res) => {
    const rows = await db.workplace.findMany({ where: { ownerId: currentUser(res).id }, include: workplaceInclude, orderBy: { id: "asc" } });
    res.json({ workplaces: rows.map(workplaceView) });
  });

  router.get("/workplaces/:id", auth, async (req, res) => {
    const user = currentUser(res);
    const workplace = await loadWorkplace(db, idParam(req));
    if (workplace === null || (workplace.ownerId !== user.id && user.role !== "ADMIN")) throw notFound();
    res.json({ workplace: workplaceView(workplace) });
  });

  router.post("/workplaces/:id/submissions", ...employer, limitUploads(deps.uploadLimit), async (req, res) => {
    const user = currentUser(res);
    const workplaceId = idParam(req);
    const owned = await db.workplace.findUnique({ where: { id: workplaceId } });
    if (owned === null || owned.ownerId !== user.id) throw notFound();
    const upload = await store.receive(req, res, { field: "document", min: 1, max: 1 });
    try {
      const fields = parse(details, req.body);
      const stored = await upload.promote();
      await db
        .$transaction(async (tx) => {
          await tx.workplaceSubmission.create({
            data: {
              workplaceId,
              pendingWorkplaceId: workplaceId,
              ...fields,
              evidence: { create: stored.map((f) => ({ ...f, ownerId: user.id })) },
            },
          });
          const holder = await tx.workplace.findUnique({ where: { approvedBusinessNumber: owned.businessNumber } });
          if (holder !== null && holder.id !== workplaceId) throw numberTaken();
        })
        .catch((e: unknown) => {
          if (isUniqueViolation(e)) throw pendingExists();
          throw e;
        });
      upload.commit();
      res.status(201).json({ workplace: workplaceView((await loadWorkplace(db, workplaceId))!) });
    } finally {
      await upload.cleanup();
    }
  });

  router.post("/workplaces/:id/submissions/:sid/cancel", ...employer, async (req, res) => {
    const user = currentUser(res);
    const workplaceId = idParam(req);
    const submissionId = idParam(req, "sid");
    const owned = await db.workplace.findUnique({ where: { id: workplaceId } });
    if (owned === null || owned.ownerId !== user.id) throw notFound();
    const now = new Date(deps.now());
    await db.$transaction(async (tx) => {
      const done = await tx.workplaceSubmission.updateMany({
        where: { id: submissionId, workplaceId, status: "PENDING" },
        data: { status: "CANCELLED", pendingWorkplaceId: null, cancelledAt: now },
      });
      if (done.count !== 1) {
        if ((await tx.workplaceSubmission.count({ where: { id: submissionId, workplaceId } })) === 0) throw notFound();
        throw invalidState("Only a submission waiting for review can be cancelled");
      }
      await markEvidenceDeleted(tx, { workplaceSubmissionId: { in: [submissionId] } }, now);
    });
    await purge([submissionId]);
    res.json({ workplace: workplaceView((await loadWorkplace(db, workplaceId))!) });
  });

  // ------------------------------------------------------------------------------------------ admin
  const admin = [auth, requireRole("ADMIN")];
  const adminWallet = async (walletAddress: string | null) => assertAdminWallet(deps.roles, walletAddress);

  router.get("/admin/workplace-submissions", ...admin, async (req, res) => {
    const { status } = parse(statusQuery, req.query);
    const rows = await db.workplaceSubmission.findMany({
      where: status === "ALL" ? {} : { status },
      include: { evidence: { orderBy: { id: "asc" } }, workplace: { include: { owner: true } } },
      orderBy: { id: "asc" },
    });
    res.json({
      submissions: rows.map((s) => ({
        ...submissionView(s),
        workplaceId: s.workplaceId,
        businessNumber: s.workplace.businessNumber,
        isReReview: s.workplace.approvedSubmissionId !== null && s.status === "PENDING",
        owner: { id: s.workplace.owner.id, email: s.workplace.owner.email, walletAddress: s.workplace.owner.walletAddress },
      })),
    });
  });

  router.post("/admin/workplace-submissions/:id/approve", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const submissionId = idParam(req);
    await adminWallet(reviewer.walletAddress);
    const now = new Date(deps.now());
    const result = await db
      .$transaction(async (tx) => {
        const done = await tx.workplaceSubmission.updateMany({
          where: { id: submissionId, status: "PENDING" },
          data: { status: "APPROVED", pendingWorkplaceId: null, reviewedById: reviewer.id, reviewedAt: now },
        });
        if (done.count !== 1) {
          if ((await tx.workplaceSubmission.count({ where: { id: submissionId } })) === 0) throw notFound();
          throw invalidState("Only a submission waiting for review can be approved");
        }
        // read after the first write: the latest committed workplace state
        const { workplace } = await tx.workplaceSubmission.findUniqueOrThrow({ where: { id: submissionId }, include: { workplace: true } });
        const previous = workplace.approvedSubmissionId;
        if (previous !== null) {
          await tx.workplaceSubmission.update({ where: { id: previous }, data: { status: "SUPERSEDED", supersededAt: now } });
          await markEvidenceDeleted(tx, { workplaceSubmissionId: { in: [previous] } }, now);
        }
        await tx.workplace.update({
          where: { id: workplace.id },
          data: { approvedSubmissionId: submissionId, approvedBusinessNumber: workplace.businessNumber },
        });
        return { workplaceId: workplace.id, ownerId: workplace.ownerId, superseded: previous };
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) throw numberTaken();
        throw e;
      });
    if (result.superseded !== null) await purge([result.superseded]);
    res.json({
      workplace: workplaceView((await loadWorkplace(db, result.workplaceId))!),
      employerRole: await employerRoleStatus(db, deps.roles, result.ownerId),
    });
  });

  router.post("/admin/workplace-submissions/:id/reject", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const submissionId = idParam(req);
    const { reason } = parse(reasonBody, req.body);
    await adminWallet(reviewer.walletAddress);
    const now = new Date(deps.now());
    const workplaceId = await db.$transaction(async (tx) => {
      const done = await tx.workplaceSubmission.updateMany({
        where: { id: submissionId, status: "PENDING" },
        data: { status: "REJECTED", pendingWorkplaceId: null, reviewedById: reviewer.id, reviewedAt: now, rejectReason: reason },
      });
      if (done.count !== 1) {
        if ((await tx.workplaceSubmission.count({ where: { id: submissionId } })) === 0) throw notFound();
        throw invalidState("Only a submission waiting for review can be rejected");
      }
      await markEvidenceDeleted(tx, { workplaceSubmissionId: { in: [submissionId] } }, now);
      return (await tx.workplaceSubmission.findUniqueOrThrow({ where: { id: submissionId } })).workplaceId;
    });
    await purge([submissionId]);
    res.json({ workplace: workplaceView((await loadWorkplace(db, workplaceId))!) });
  });

  router.post("/admin/workplaces/:id/revoke", ...admin, async (req, res) => {
    const reviewer = currentUser(res);
    const workplaceId = idParam(req);
    const { reason } = parse(reasonBody, req.body);
    await adminWallet(reviewer.walletAddress);
    const current = await db.workplace.findUnique({ where: { id: workplaceId } });
    if (current === null) throw notFound();
    const approvedId = current.approvedSubmissionId;
    if (approvedId === null) throw invalidState("Only an approved workplace can be revoked");
    await deps.testHooks?.beforeRevokeTransaction?.();
    const now = new Date(deps.now());
    const affected = await db.$transaction(async (tx) => {
      // one transaction: approval pointer and number cleared, approved -> REVOKED, pending -> CANCELLED.
      // Conditional on the approval read above: a concurrent approval / revocation makes this a 409.
      const cleared = await tx.workplace.updateMany({
        where: { id: workplaceId, approvedSubmissionId: approvedId },
        data: { approvedSubmissionId: null, approvedBusinessNumber: null },
      });
      if (cleared.count !== 1) throw invalidState("The workplace's approval changed; reload and try again");
      await tx.workplaceSubmission.update({
        where: { id: approvedId },
        data: { status: "REVOKED", revokedById: reviewer.id, revokedAt: now, revokeReason: reason },
      });
      // read after the first write: the pending submission (re-review) as committed now
      const pending = await tx.workplaceSubmission.findMany({ where: { workplaceId, status: "PENDING" }, select: { id: true } });
      await tx.workplaceSubmission.updateMany({
        where: { workplaceId, status: "PENDING" },
        data: { status: "CANCELLED", pendingWorkplaceId: null, cancelledAt: now },
      });
      const ids = [approvedId, ...pending.map((p) => p.id)];
      await markEvidenceDeleted(tx, { workplaceSubmissionId: { in: ids } }, now);
      return ids;
    });
    await purge(affected);
    res.json({
      workplace: workplaceView((await loadWorkplace(db, workplaceId))!),
      employerRole: await employerRoleStatus(db, deps.roles, current.ownerId),
    });
  });

  return router;
}
