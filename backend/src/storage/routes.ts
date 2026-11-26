/**
 * GET /files/:id (stage 9): download an evidence file. Only its submitter and admins; anyone else gets 404
 * (existence is not revealed). A logically deleted file is 410 even if its physical deletion failed.
 */
import { Router } from "express";
import { currentUser, requireAuth } from "../auth/middleware.js";
import { AppError } from "../http/errors.js";
import { idParam, notFound, type ReviewDeps } from "../modules/common.js";

export function fileRoutes(deps: ReviewDeps) {
  const router = Router();
  router.get("/files/:id", requireAuth(deps), async (req, res) => {
    const user = currentUser(res);
    const file = await deps.db.evidenceFile.findUnique({ where: { id: idParam(req) } });
    if (file === null || (file.ownerId !== user.id && user.role !== "ADMIN")) throw notFound();
    if (file.deletedAt !== null) throw new AppError(410, "FILE_DELETED", "This evidence file was deleted");
    const full = deps.store.pathOf(file.storageName);
    await new Promise<void>((resolve, reject) => {
      res.sendFile(
        full,
        {
          dotfiles: "deny",
          headers: {
            "Content-Type": file.mimeType,
            "Content-Disposition": `attachment; filename="evidence-${file.id}.${file.storageName.split(".")[1]}"`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        },
        (err) => {
          if (!err) return resolve();
          if (res.headersSent) return resolve();
          reject((err as NodeJS.ErrnoException).code === "ENOENT" ? new AppError(404, "FILE_MISSING", "The evidence file is missing on the server") : err);
        },
      );
    });
  });
  return router;
}
