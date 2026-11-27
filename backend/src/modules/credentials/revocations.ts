/**
 * Off-chain revocation reasons (DECISIONS.md §15.14, §16 E1). CareerSBT records only that a credential was
 * revoked (status REVOKED, version + 1, consent nonce + 1) and by whom (CredentialRevoked.actor). The reason
 * code and details are kept here and are readable only by SlotIn admins and the credential's owner; employers
 * and external verifiers see the on-chain status only.
 *
 * Two initiators, same flow (record -> transaction -> CONFIRMED from the receipt's CredentialRevoked event of
 * exactly this token, version and actor, or found in the chain's events when the hash was not reported; a
 * reverted transaction returns to PREPARED, no re-send; STALE once the on-chain version moved):
 *   ADMIN  — an admin records a reason (required) and sends revoke() from the admin wallet (direct).
 *   HOLDER — the worker gives up their own ACTIVE credential without admin approval: reason optional, then
 *            revokeByHolder() signed by the worker and gas-sponsored through POST /relay. A revocation sent
 *            outside SlotIn (direct contract call) is shown from the chain with no recorded reason.
 * One open ADMIN and one open HOLDER record per token; whichever the chain executes first is CONFIRMED and
 * the other becomes STALE (the actor check keeps one from being confirmed by the other's event).
 *
 * Admin (ADMIN, linked wallet = CareerSBT owner for prepare / submitted):
 *   POST /admin/credentials/revocations                 { workerId, reasonCode, reasonDetail }
 *   GET  /admin/credentials/revocations?state=&workerId=
 *   POST /admin/credentials/revocations/:id/submitted   { txHash }
 *   POST /admin/credentials/revocations/:id/reconcile
 *   POST /admin/credentials/revocations/:id/cancel      PREPARED only
 *   GET  /admin/credentials/holders                     workers with a linked wallet and their on-chain
 *                                                       CareerSBT (token, status, version) to pick a target
 * Worker (WORKER, own credential only):
 *   GET  /credentials/revocations                       on-chain status, on-chain revocation history (who:
 *                                                       holder / admin), own records with reasons
 *   POST /credentials/revocations                       { reasonDetail? } record a HOLDER revocation of the
 *                                                       own ACTIVE credential; returns the revokeByHolder call
 *   POST /credentials/revocations/:id/submitted         { txHash } (the relayed transaction)
 *   POST /credentials/revocations/:id/reconcile
 *   POST /credentials/revocations/:id/cancel            PREPARED only
 */
import { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth, requireRole, requireWallet } from "../../auth/middleware.js";
import { CredentialStatus, type CareerChain } from "../../chain/career.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { CredentialRevocation } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { idParam, invalidState, iso, isUniqueViolation, notFound, parse, text } from "../common.js";
import { assertCareerOwner, type CredentialDeps } from "./service.js";

export const REVOKE_REASON_CODES = ["ISSUANCE_ERROR", "INVALID_EVIDENCE", "WORKER_REQUEST", "OTHER"] as const;
/** codes an admin may choose; WORKER_REQUEST belongs to the holder's own revocation */
export const ADMIN_REASON_CODES = ["ISSUANCE_ERROR", "INVALID_EVIDENCE", "OTHER"] as const;
const OPEN = ["PREPARED", "SUBMITTED"] as const;

type Deps = Pick<CredentialDeps, "db" | "now" | "career" | "confirmations">;

const prepareBody = z.object({
  workerId: z.number().int().positive(),
  reasonCode: z.enum(ADMIN_REASON_CODES),
  reasonDetail: text(500),
});
const holderBody = z.object({ reasonDetail: text(500).optional() }).strict();
const activeKey = (r: { initiator: "ADMIN" | "HOLDER"; tokenId: string }) => (r.initiator === "HOLDER" ? `holder:${r.tokenId}` : r.tokenId);
const txBody = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte transaction hash") });
const stateQuery = z.object({
  state: z.enum(["PREPARED", "SUBMITTED", "CONFIRMED", "STALE", "CANCELLED", "ALL"]).default("ALL"),
  workerId: z.coerce.number().int().positive().optional(),
});

/** Admin: records the reason and returns the revoke transaction values. */
export async function prepareRevocation(deps: Deps, adminId: number, body: z.infer<typeof prepareBody>): Promise<CredentialRevocation> {
  const { db, career } = deps;
  const worker = await db.user.findUnique({ where: { id: body.workerId } });
  if (worker === null || worker.role !== "WORKER" || worker.walletAddress === null) throw notFound();
  const owner = worker.walletAddress;
  const tokenId = await chainRead(() => career.tokenOf(owner));
  if (tokenId === 0n) throw invalidState("This worker has no CareerSBT");
  const c = await chainRead(() => career.credentialOf(tokenId));
  if (c.status !== CredentialStatus.ACTIVE) throw invalidState("Only an ACTIVE credential can be revoked");
  try {
    return await db.credentialRevocation.create({
      data: {
        workerId: worker.id,
        owner,
        tokenId: tokenId.toString(),
        expectedVersion: c.version,
        revokedVersion: c.version + 1,
        initiator: "ADMIN",
        reasonCode: body.reasonCode,
        reasonDetail: body.reasonDetail,
        requestedById: adminId,
        activeTokenId: tokenId.toString(),
      },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(409, "REVOCATION_IN_PROGRESS", "A revocation of this credential is already in progress");
    throw e;
  }
}

/**
 * Worker: records the holder's own revocation (optional reason) and returns the revokeByHolder values. An
 * open record of the worker that was never sent (PREPARED) is replaced; one already sent stops this.
 */
export async function prepareHolderRevocation(deps: Deps, workerId: number, wallet: string, reasonDetail: string | undefined): Promise<CredentialRevocation> {
  const { db, career } = deps;
  const tokenId = await chainRead(() => career.tokenOf(wallet));
  if (tokenId === 0n) throw invalidState("You have no CareerSBT");
  const c = await chainRead(() => career.credentialOf(tokenId));
  if (c.status !== CredentialStatus.ACTIVE) throw invalidState("Only an ACTIVE credential can be revoked");
  const key = activeKey({ initiator: "HOLDER", tokenId: tokenId.toString() });
  await db.credentialRevocation.updateMany({ where: { activeTokenId: key, state: "PREPARED", workerId }, data: { state: "CANCELLED", activeTokenId: null, cancelledAt: new Date(deps.now()), note: "replaced by a new request" } });
  try {
    return await db.credentialRevocation.create({
      data: {
        workerId,
        owner: wallet,
        tokenId: tokenId.toString(),
        expectedVersion: c.version,
        revokedVersion: c.version + 1,
        initiator: "HOLDER",
        reasonCode: "WORKER_REQUEST",
        reasonDetail: reasonDetail ?? null,
        requestedById: workerId,
        activeTokenId: key,
      },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(409, "REVOCATION_IN_PROGRESS", "A revocation of this credential is already in progress");
    throw e;
  }
}

export async function markRevocationSubmitted(deps: Deps, id: number, txHash: string): Promise<CredentialRevocation> {
  const done = await deps.db.credentialRevocation.updateMany({
    where: { id, state: "PREPARED" },
    data: { state: "SUBMITTED", txHash: txHash.toLowerCase(), submittedAt: new Date(deps.now()), note: null },
  });
  if (done.count !== 1) {
    const r = await deps.db.credentialRevocation.findUnique({ where: { id } });
    if (r === null) throw notFound();
    if (!(r.state === "SUBMITTED" && r.txHash === txHash.toLowerCase())) throw invalidState("Only a prepared revocation can be submitted");
  }
  return reconcileRevocation(deps, id);
}

async function finish(deps: Deps, r: CredentialRevocation, data: { state: "CONFIRMED" | "STALE"; confirmedBlock?: number; txHash?: string; note?: string }) {
  await deps.db.credentialRevocation.updateMany({
    where: { id: r.id, state: { in: [...OPEN] } },
    data: {
      state: data.state,
      activeTokenId: null,
      ...(data.state === "CONFIRMED" ? { confirmedAt: new Date(deps.now()), confirmedBlock: data.confirmedBlock, txHash: data.txHash } : {}),
      note: data.note ?? null,
    },
  });
}

/** Never sends anything: reads the receipt / events and the on-chain credential. */
export async function reconcileRevocation(deps: Deps, id: number): Promise<CredentialRevocation> {
  const { db, career } = deps;
  let r = await db.credentialRevocation.findUnique({ where: { id } });
  if (r === null) throw notFound();
  if (!(OPEN as readonly string[]).includes(r.state)) return r;
  const tokenId = BigInt(r.tokenId);
  // same token and version, and the expected actor: the holder for HOLDER, anyone else (the admin) for ADMIN
  const byHolder = (actor: string) => actor.toLowerCase() === r!.owner.toLowerCase();
  const matches = (ev: { tokenId: bigint; version: number; actor: string }) =>
    ev.tokenId === tokenId && ev.version === r!.revokedVersion && (r!.initiator === "HOLDER" ? byHolder(ev.actor) : !byHolder(ev.actor));

  // 1. the reported transaction
  if (r.txHash !== null) {
    const receipt = await chainRead(() => career.receipt(r!.txHash!));
    if (receipt !== null) {
      const ev = receipt.status === 1 ? receipt.revocations.find(matches) : undefined;
      if (ev !== undefined) {
        if (receipt.confirmations >= deps.confirmations) await finish(deps, r, { state: "CONFIRMED", confirmedBlock: ev.blockNumber, txHash: ev.txHash.toLowerCase() });
        return db.credentialRevocation.findUniqueOrThrow({ where: { id } });
      }
      await db.credentialRevocation.updateMany({
        where: { id, state: "SUBMITTED", txHash: r.txHash },
        data: { state: "PREPARED", txHash: null, note: receipt.status === 1 ? `tx ${r.txHash} does not revoke this version` : `tx ${r.txHash} reverted` },
      });
      r = await db.credentialRevocation.findUniqueOrThrow({ where: { id } });
    }
  }
  // 2. revoked by any transaction (unreported hash)
  const ev = (await chainRead(() => career.revocations(tokenId))).find(matches);
  if (ev !== undefined) {
    const receipt = await chainRead(() => career.receipt(ev.txHash));
    if (receipt !== null && receipt.status === 1 && receipt.confirmations >= deps.confirmations) {
      await finish(deps, r, { state: "CONFIRMED", confirmedBlock: ev.blockNumber, txHash: ev.txHash.toLowerCase() });
    }
    return db.credentialRevocation.findUniqueOrThrow({ where: { id } });
  }
  // 3. not revoked at this version by the expected actor: once the version moved, this one can no longer succeed
  const c = await chainRead(() => career.credentialOf(tokenId));
  if (c.version !== r.expectedVersion) await finish(deps, r, { state: "STALE", note: `on-chain version ${c.version}, revocation built on ${r.expectedVersion}` });
  return db.credentialRevocation.findUniqueOrThrow({ where: { id } });
}

export async function reconcileRevocations(deps: Deps & { log: (m: string, d: unknown) => void }) {
  const open = await deps.db.credentialRevocation.findMany({ where: { state: { in: [...OPEN] } }, select: { id: true } });
  for (const { id } of open) {
    try {
      await reconcileRevocation(deps, id);
    } catch (e) {
      deps.log("revocation reconcile failed (will retry)", { revocationId: id, error: (e as Error).message });
    }
  }
}

export function revocationView(r: CredentialRevocation, forAdmin: boolean) {
  return {
    id: r.id,
    tokenId: r.tokenId,
    revokedVersion: r.revokedVersion,
    initiator: r.initiator,
    reasonCode: r.reasonCode,
    reasonDetail: r.reasonDetail,
    state: r.state,
    txHash: r.txHash,
    confirmedAt: iso(r.confirmedAt),
    createdAt: r.createdAt.toISOString(),
    ...(forAdmin
      ? {
          workerId: r.workerId,
          owner: r.owner,
          expectedVersion: r.expectedVersion,
          requestedById: r.requestedById,
          submittedAt: iso(r.submittedAt),
          cancelledAt: iso(r.cancelledAt),
          note: r.note,
          tx: r.initiator === "ADMIN" && (OPEN as readonly string[]).includes(r.state) ? { function: "revoke", tokenId: r.tokenId, expectedVersion: r.expectedVersion } : null,
        }
      : {
          tx: r.initiator === "HOLDER" && r.state === "PREPARED" ? { function: "revokeByHolder", tokenId: r.tokenId, expectedVersion: r.expectedVersion } : null,
        }),
  };
}

/** On-chain status of a worker's credential for the worker's own view. */
async function ownStatus(career: CareerChain, wallet: string) {
  const tokenId = await chainRead(() => career.tokenOf(wallet));
  if (tokenId === 0n) return { tokenId: null, status: "NONE" as const, version: 0 };
  const c = await chainRead(() => career.credentialOf(tokenId));
  return { tokenId: tokenId.toString(), status: c.status === CredentialStatus.ACTIVE ? ("ACTIVE" as const) : ("REVOKED" as const), version: c.version };
}

export function revocationRoutes(deps: CredentialDeps): Router {
  const router = Router();
  const { db } = deps;
  const auth = requireAuth(deps);
  const admin = [auth, requireRole("ADMIN")];
  const worker = [auth, requireRole("WORKER"), requireWallet()];

  // worker: own records only (reason included); nothing of other workers is reachable
  router.get("/credentials/revocations", ...worker, async (_req, res) => {
    const user = currentUser(res);
    const rows = await db.credentialRevocation.findMany({
      where: { workerId: user.id, OR: [{ state: "CONFIRMED" }, { initiator: "HOLDER", state: { in: [...OPEN] } }] },
      orderBy: { id: "asc" },
    });
    const onchain = await ownStatus(deps.career, user.walletAddress!);
    // on-chain history of the own token: who revoked (the holder or SlotIn's admin), never why
    const events = onchain.tokenId === null ? [] : await chainRead(() => deps.career.revocations(BigInt(onchain.tokenId!)));
    const latest = rows.filter((r) => r.state === "CONFIRMED").at(-1);
    res.json({
      credential: onchain,
      // revoked on-chain without a SlotIn record of this version (e.g. a direct contract call)
      reasonRecorded: onchain.status !== "REVOKED" || (latest !== undefined && latest.revokedVersion === onchain.version),
      history: events.map((e) => ({ version: e.version, by: e.actor.toLowerCase() === user.walletAddress!.toLowerCase() ? "HOLDER" : "ADMIN", txHash: e.txHash, blockNumber: e.blockNumber })),
      revocations: rows.map((r) => revocationView(r, false)),
    });
  });

  // worker: give up the own ACTIVE credential (no admin approval); the transaction goes through POST /relay
  router.post("/credentials/revocations", ...worker, async (req, res) => {
    const user = currentUser(res);
    const { reasonDetail } = parse(holderBody, req.body ?? {});
    const r = await prepareHolderRevocation(deps, user.id, user.walletAddress!, reasonDetail);
    res.status(201).json({ revocation: revocationView(r, false), contract: deps.career.address });
  });

  const ownHolder = async (id: number, workerId: number) => {
    const r = await db.credentialRevocation.findUnique({ where: { id } });
    if (r === null || r.workerId !== workerId || r.initiator !== "HOLDER") throw notFound();
    return r;
  };

  router.post("/credentials/revocations/:id/submitted", ...worker, async (req, res) => {
    const id = idParam(req);
    await ownHolder(id, currentUser(res).id);
    res.json({ revocation: revocationView(await markRevocationSubmitted(deps, id, parse(txBody, req.body).txHash), false) });
  });

  router.post("/credentials/revocations/:id/reconcile", ...worker, async (req, res) => {
    const id = idParam(req);
    await ownHolder(id, currentUser(res).id);
    res.json({ revocation: revocationView(await reconcileRevocation(deps, id), false) });
  });

  router.post("/credentials/revocations/:id/cancel", ...worker, async (req, res) => {
    const id = idParam(req);
    await ownHolder(id, currentUser(res).id);
    const done = await db.credentialRevocation.updateMany({ where: { id, state: "PREPARED" }, data: { state: "CANCELLED", activeTokenId: null, cancelledAt: new Date(deps.now()) } });
    if (done.count !== 1) throw invalidState("Only a revocation that was not sent can be cancelled");
    res.json({ revocation: revocationView(await db.credentialRevocation.findUniqueOrThrow({ where: { id } }), false) });
  });

  // ---------------------------------------------------------------- admin: pick a target worker
  router.get("/admin/credentials/holders", ...admin, async (_req, res) => {
    const workers = await db.user.findMany({ where: { role: "WORKER", walletAddress: { not: null } }, orderBy: { id: "asc" } });
    const holders = [];
    for (const w of workers) {
      const s = await ownStatus(deps.career, w.walletAddress!);
      holders.push({ workerId: w.id, email: w.email, wallet: w.walletAddress, tokenId: s.tokenId, status: s.status, version: s.version });
    }
    res.json({ holders });
  });

  router.post("/admin/credentials/revocations", ...admin, async (req, res) => {
    const user = currentUser(res);
    await assertCareerOwner(deps, user.walletAddress);
    const r = await prepareRevocation(deps, user.id, parse(prepareBody, req.body));
    res.status(201).json({ revocation: revocationView(r, true) });
  });

  router.get("/admin/credentials/revocations", ...admin, async (req, res) => {
    const q = parse(stateQuery, req.query);
    const rows = await db.credentialRevocation.findMany({
      where: { ...(q.state === "ALL" ? {} : { state: q.state }), ...(q.workerId === undefined ? {} : { workerId: q.workerId }) },
      orderBy: { id: "desc" },
    });
    res.json({ revocations: rows.map((r) => revocationView(r, true)) });
  });

  router.post("/admin/credentials/revocations/:id/submitted", ...admin, async (req, res) => {
    await assertCareerOwner(deps, currentUser(res).walletAddress);
    const r = await markRevocationSubmitted(deps, idParam(req), parse(txBody, req.body).txHash);
    res.json({ revocation: revocationView(r, true) });
  });

  router.post("/admin/credentials/revocations/:id/reconcile", ...admin, async (req, res) => {
    res.json({ revocation: revocationView(await reconcileRevocation(deps, idParam(req)), true) });
  });

  router.post("/admin/credentials/revocations/:id/cancel", ...admin, async (req, res) => {
    const id = idParam(req);
    const done = await db.credentialRevocation.updateMany({ where: { id, state: "PREPARED", initiator: "ADMIN" }, data: { state: "CANCELLED", activeTokenId: null, cancelledAt: new Date(deps.now()) } });
    if (done.count !== 1) {
      if ((await db.credentialRevocation.count({ where: { id } })) === 0) throw notFound();
      throw invalidState("Only a revocation that was not sent can be cancelled");
    }
    res.json({ revocation: revocationView(await db.credentialRevocation.findUniqueOrThrow({ where: { id } }), true) });
  });

  return router;
}
