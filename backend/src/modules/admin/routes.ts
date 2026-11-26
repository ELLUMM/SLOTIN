/**
 * GET /admin/employer-permissions (stage 9, ADMIN): DB workplace approvals vs the on-chain employer role.
 *   GRANT_EMPLOYER   approved workplaces > 0 but isEmployer == false  -> the admin sends grantEmployer
 *   REVOKE_EMPLOYER  approved workplaces == 0 but isEmployer == true  -> the admin sends revokeEmployer
 * Also reports whether the logged-in admin's linked wallet is the current on-chain admin().
 * Covers EMPLOYER accounts known to the database; addresses that hold the role without an account need
 * the EmployerGranted logs (stage 11 log scanning). The backend never sends these transactions; the
 * frontend re-reads this right before the admin signs grant / revoke.
 */
import { Router } from "express";
import { currentUser, requireAuth, requireRole } from "../../auth/middleware.js";
import { adminWalletStatus, chainRead } from "../../chain/employer-roles.js";
import type { ReviewDeps } from "../common.js";
import { employerAction } from "../workplaces/service.js";

export function adminRoutes(deps: ReviewDeps) {
  const router = Router();
  router.get("/admin/employer-permissions", requireAuth(deps), requireRole("ADMIN"), async (_req, res) => {
    const adminWallet = await adminWalletStatus(deps.roles, currentUser(res).walletAddress);
    const employers = await deps.db.user.findMany({
      where: { role: "EMPLOYER", OR: [{ walletAddress: { not: null } }, { workplaces: { some: {} } }] },
      include: { workplaces: { select: { approvedSubmissionId: true } } },
      orderBy: { id: "asc" },
    });
    const rows = [];
    for (const u of employers) {
      const approvedWorkplaces = u.workplaces.filter((w) => w.approvedSubmissionId !== null).length;
      const wallet = u.walletAddress;
      const isEmployer = wallet === null ? false : await chainRead(() => deps.roles.isEmployer(wallet));
      rows.push({
        userId: u.id,
        email: u.email,
        walletAddress: wallet,
        approvedWorkplaces,
        isEmployer,
        action: employerAction(approvedWorkplaces, isEmployer),
      });
    }
    res.json({ adminWallet, employers: rows, mismatches: rows.filter((r) => r.action !== null).length });
  });
  return router;
}
