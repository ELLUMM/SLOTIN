/**
 * Workplace state (stage 9). A workplace's effective state is derived from its submissions:
 *  APPROVED   approvedSubmissionId is set (its details are the ones in effect; a PENDING re-review does
 *             not change them until it is approved: D2)
 *  PENDING    never approved yet / not approved now, and a submission is waiting for review
 *  otherwise  the status of the latest decision (REJECTED / REVOKED / CANCELLED); a revocation also
 *             cancels a pending re-review at the same instant, and then REVOKED is shown
 * The on-chain employer role is per wallet (account), read from the chain and never stored: an employer
 * needs grantEmployer once their first workplace is approved and revokeEmployer once their last approved
 * workplace is revoked. Ownership and approval of an individual workplace are checked by the backend only
 * (a direct contract call cannot be limited per workplace: accepted design limitation).
 */
import type { User } from "../../generated/prisma/client.ts";
import { chainRead, type EmployerRoles } from "../../chain/employer-roles.js";
import type { Db } from "../../db/client.js";
import { AppError } from "../../http/errors.js";
import { evidenceView, iso, notFound } from "../common.js";
import { formatBusinessNumber } from "./business-number.js";

export const workplaceInclude = {
  submissions: { orderBy: { id: "asc" as const }, include: { evidence: { orderBy: { id: "asc" as const } } } },
};

type WorkplaceRow = NonNullable<Awaited<ReturnType<typeof loadWorkplace>>>;
type SubmissionRow = WorkplaceRow["submissions"][number];

export const loadWorkplace = (db: Db, id: number) => db.workplace.findUnique({ where: { id }, include: workplaceInclude });

export function submissionView(s: SubmissionRow) {
  return {
    id: s.id,
    status: s.status,
    name: s.name,
    address: s.address,
    workCategoryCode: s.workCategoryCode,
    createdAt: s.createdAt.toISOString(),
    reviewedAt: iso(s.reviewedAt),
    rejectReason: s.rejectReason,
    revokedAt: iso(s.revokedAt),
    revokeReason: s.revokeReason,
    cancelledAt: iso(s.cancelledAt),
    supersededAt: iso(s.supersededAt),
    evidence: s.evidence.map(evidenceView),
  };
}

export function workplaceView(w: WorkplaceRow) {
  const approved = w.submissions.find((s) => s.id === w.approvedSubmissionId) ?? null;
  const pending = w.submissions.find((s) => s.status === "PENDING") ?? null;
  const decidedAt = (x: SubmissionRow) => (x.revokedAt ?? x.cancelledAt ?? x.reviewedAt ?? x.supersededAt ?? x.createdAt).getTime();
  const latest =
    [...w.submissions].sort((x, y) => decidedAt(y) - decidedAt(x) || Number(y.status === "REVOKED") - Number(x.status === "REVOKED") || y.id - x.id)[0] ??
    null;
  return {
    id: w.id,
    ownerId: w.ownerId,
    businessNumber: formatBusinessNumber(w.businessNumber),
    status: approved !== null ? "APPROVED" : pending !== null ? "PENDING" : (latest?.status ?? "PENDING"),
    /** details in effect (null = not approved) */
    approved: approved && submissionView(approved),
    /** submission waiting for review (a re-review when `approved` is set) */
    pending: pending && submissionView(pending),
    submissions: w.submissions.map(submissionView),
    createdAt: w.createdAt.toISOString(),
  };
}

export type EmployerAction = "GRANT_EMPLOYER" | "REVOKE_EMPLOYER" | null;

export const employerAction = (approvedWorkplaces: number, isEmployer: boolean): EmployerAction =>
  approvedWorkplaces > 0 && !isEmployer ? "GRANT_EMPLOYER" : approvedWorkplaces === 0 && isEmployer ? "REVOKE_EMPLOYER" : null;

/**
 * DB approval vs on-chain role of one employer, for the response of an approval or revocation. The DB
 * change is already committed, so a failing chain read gives isEmployer/action null instead of an error.
 * The admin must re-check (GET /admin/employer-permissions) right before sending grant / revoke.
 */
export async function employerRoleStatus(db: Db, roles: EmployerRoles, ownerId: number) {
  const owner = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  const approvedWorkplaces = await db.workplace.count({ where: { ownerId, approvedSubmissionId: { not: null } } });
  let isEmployer: boolean | null = null;
  if (owner.walletAddress !== null) {
    try {
      isEmployer = await roles.isEmployer(owner.walletAddress);
    } catch {
      isEmployer = null;
    }
  }
  return {
    userId: owner.id,
    walletAddress: owner.walletAddress,
    approvedWorkplaces,
    isEmployer,
    action: isEmployer === null ? null : employerAction(approvedWorkplaces, isEmployer),
  };
}

/**
 * Access check for features that act for a workplace (posting creation, hiring offers: stage 12).
 * EMPLOYER role, linked wallet, owner of the workplace, workplace approved, and the on-chain employer
 * role of the linked wallet. Returns the workplace and the approved details in effect.
 */
export async function requireApprovedWorkplace(deps: { db: Db; roles: EmployerRoles }, user: User, workplaceId: number) {
  if (user.role !== "EMPLOYER") throw new AppError(403, "FORBIDDEN", "This account's role may not use this API");
  if (user.walletAddress === null) throw new AppError(403, "WALLET_REQUIRED", "Link a wallet to this account first");
  const workplace = await deps.db.workplace.findUnique({ where: { id: workplaceId }, include: { approvedSubmission: true } });
  if (workplace === null || workplace.ownerId !== user.id) throw notFound();
  if (workplace.approvedSubmission === null) {
    throw new AppError(403, "WORKPLACE_NOT_APPROVED", "This workplace is not approved");
  }
  const wallet = user.walletAddress;
  if (!(await chainRead(() => deps.roles.isEmployer(wallet)))) {
    throw new AppError(403, "EMPLOYER_ROLE_MISSING", "Your wallet does not hold the on-chain employer role yet");
  }
  return { workplace, approved: workplace.approvedSubmission };
}
