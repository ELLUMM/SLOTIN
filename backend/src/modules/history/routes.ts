/**
 * Trade history routes (DECISIONS.md §9-2, §9-3, §9-7; IMPLEMENTATION_PLAN B). Read from the chain at one fixed
 * block per request; nothing stored. Objective aggregates only for other users; individual trades, timelines and
 * certificates only for the parties. No fault judgement, trust score or rating.
 *
 *   GET /jobs/:jobId/timeline          parties (employer, hired worker): full on-chain history with evidence
 *   GET /jobs/:jobId/certificate.pdf   parties: work trade certificate (generated on request, not stored)
 *   GET /workers/:userId/history       the worker: career + statistics + recent trades + unverified list;
 *                                      an employer the worker applied to: aggregates only
 *   GET /employers/:userId/history     any signed-in user: aggregates; the employer: + own recent jobs
 *   GET /career/summary                the worker: external career (CareerSBT) and internal SlotIn career side by
 *                                      side, read at one block, kept apart (the SBT is never updated from trades)
 */
import { Router } from "express";
import { currentUser, requireAuth } from "../../auth/middleware.js";
import { AppError } from "../../http/errors.js";
import { idParam, notFound, type ReviewDeps } from "../common.js";
import { certificateData, renderCertificatePdf } from "./certificate.js";
import { buildTimeline, employerHistory, type HistoryDeps, isParty, loadJob, workerCareerAt, workerHistory } from "./service.js";
import type { CareerChain } from "../../chain/career.js";
import { requireRole } from "../../auth/middleware.js";
import { QualificationReader } from "../postings/qualification.js";

const JOB_ID = /^[1-9][0-9]{0,77}$/;
const notParty = () => new AppError(403, "NOT_JOB_PARTY", "Only the employer and the hired worker of this job can see it");

export function historyRoutes(deps: ReviewDeps & HistoryDeps & { career: CareerChain }): Router {
  const router = Router();
  const auth = requireAuth(deps);
  /** chain reads: an unreachable node (or any read failure) is 503, with the cause logged */
  async function chainRead<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      if (e instanceof AppError) throw e;
      deps.log("trade history read failed", e);
      throw new AppError(503, "CHAIN_UNAVAILABLE", "The blockchain history could not be read");
    }
  }

  async function partyJob(req: { params: Record<string, string | string[]> }, wallet: string | null) {
    const jobId = String(req.params.jobId);
    if (!JOB_ID.test(jobId)) throw notFound();
    const base = await chainRead(() => loadJob(deps, jobId));
    if (base === null) throw notFound(); // not a SlotIn job
    if (!isParty(base, wallet)) throw notParty();
    return base;
  }

  router.get("/jobs/:jobId/timeline", auth, async (req, res) => {
    const base = await partyJob(req, currentUser(res).walletAddress);
    res.json({ timeline: await chainRead(() => buildTimeline(deps, base)) });
  });

  router.get("/jobs/:jobId/certificate.pdf", auth, async (req, res) => {
    const base = await partyJob(req, currentUser(res).walletAddress);
    const timeline = await chainRead(() => buildTimeline(deps, base));
    const pdf = await renderCertificatePdf(certificateData(timeline, deps.now()));
    res.setHeader("content-type", "application/pdf");
    res.setHeader("content-disposition", `attachment; filename="slotin-job-${timeline.job.jobId}-certificate.pdf"`);
    res.setHeader("cache-control", "no-store");
    res.send(pdf);
  });

  router.get("/workers/:id/history", auth, async (req, res) => {
    const viewer = currentUser(res);
    const target = await deps.db.user.findUnique({ where: { id: idParam(req) } });
    if (target === null || target.role !== "WORKER") throw notFound();
    const self = viewer.id === target.id;
    if (!self) {
      // an employer whose posting the worker applied to (§9-7)
      const applied = viewer.role === "EMPLOYER" && (await deps.db.application.count({ where: { workerId: target.id, posting: { workplace: { ownerId: viewer.id } } } })) > 0;
      if (!applied) throw new AppError(403, "FORBIDDEN", "Only the worker and employers the worker applied to can see this history");
    }
    if (target.walletAddress === null) {
      res.json({ history: null, reason: "NO_WALLET" });
      return;
    }
    res.json({ history: await chainRead(() => workerHistory(deps, target.walletAddress!, self)) });
  });

  router.get("/employers/:id/history", auth, async (req, res) => {
    const viewer = currentUser(res);
    const target = await deps.db.user.findUnique({ where: { id: idParam(req) } });
    if (target === null || target.role !== "EMPLOYER") throw notFound();
    if (target.walletAddress === null) {
      res.json({ history: null, reason: "NO_WALLET" });
      return;
    }
    res.json({ history: await chainRead(() => employerHistory(deps, target.walletAddress!, viewer.id === target.id)) });
  });

  router.get("/career/summary", auth, requireRole("WORKER"), async (_req, res) => {
    const user = currentUser(res);
    if (user.walletAddress === null) {
      res.json({ summary: null, reason: "NO_WALLET" });
      return;
    }
    const reader = new QualificationReader(deps);
    const basis = await reader.basis();
    if (basis === null) throw new AppError(503, "CHAIN_UNAVAILABLE", "The blockchain could not be read");
    const sbt = await reader.credential(user.walletAddress);
    const internal = await chainRead(() => workerCareerAt(deps, user.walletAddress!, { blockNumber: basis.blockNumber, timestamp: BigInt(basis.timestamp) }));
    res.json({
      summary: {
        basis,
        wallet: user.walletAddress,
        // external certified career (CareerSBT); UNAVAILABLE = the read failed (never shown as "none")
        external: sbt === "UNAVAILABLE" ? { state: "UNAVAILABLE" } : sbt === null ? { state: "NONE" } : { state: sbt.status === 1 ? "ACTIVE" : "REVOKED", tokenId: sbt.tokenId.toString(), version: sbt.version, months: sbt.months },
        // internal SlotIn career (B2 rules): settled trades, contracted hours, latest dates are display only
        internal: internal.career,
        stats: internal.stats,
      },
    });
  });

  return router;
}
