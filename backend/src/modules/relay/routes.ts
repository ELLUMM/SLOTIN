/**
 * Gas sponsoring (DECISIONS.md §9-9, §16 F). The user signs an EIP-712 ForwardRequest in MetaMask; SlotIn's
 * relayer submits it with Forwarder.execute and pays the gas. The relayer never acts for anyone: a request
 * does exactly what its signer signed, and only if it passes every check below.
 *
 *   POST /relay                 { request: { from, to, value, gas, deadline, data, signature } }
 *   GET  /relay/requests        own requests (newest first)
 *   GET  /relay/requests/:id    one own request; an unclear outcome (SUBMITTED / UNKNOWN) is checked again
 *                               from the receipt and the forwarder nonce (never re-sent)
 *   POST /relay/requests/:id/retry   explicit retry of a REJECTED / FAILED request whose signature is still
 *                               valid (same row, attemptCount + 1; every check runs again)
 *   GET  /relay/limits          the caller's remaining sponsored calls, gas caps and fee caps
 *
 * Checks, in order (any failure: nothing is sent):
 *   1. signed-in user with a linked wallet = request.from; value = 0
 *   2. allow-listed target + function (policy.ts), the user's role, gas <= the function's cap
 *   3. deadline checked against max(latest block time, this server's clock) — never a client-supplied time:
 *      not already passed, and at most the signature validity (+ 60 s clock margin) ahead. On a local node
 *      that mines only with transactions, the latest block may be minutes old while the next block takes
 *      the wall-clock time, and the forwarder judges the deadline by that next block (DECISIONS.md §16 F)
 *   4. backend checks of the call (createJob / approve / hireWorker: postings/relay-checks.ts;
 *      revokeByHolder: the caller's own token). createJob: one deposit per draft (postings/deposit.ts)
 *   5. one unfinished request per user at a time (sequential per user)
 *   6. per-user limits over the last 24 h (worker / employer general calls; faucet per worker account —
 *      employers' faucet calls are not counted, DECISIONS.md §16 2026-11-29; the platform spend cap still applies)
 *   7. signature recovered at the current forwarder nonce = from, Forwarder.verify; a request already used
 *      is recognised by its signature hash; the EIP-712 digest (domain + nonce) is unique (duplicates refused)
 *   then in the single in-process send queue (one relayer transaction at a time):
 *   8. createJob: no other attempt of the same draft appeared or restarted since check 4 (serialised here,
 *      so two requests of one draft can never both be sent); verify again, full simulation (estimateGas of
 *      execute; the inner custom error decoded on failure)
 *   9. fee caps, platform spend cap over the last 24 h (worst case of this request + actual cost of sent ones),
 *      relayer balance
 *  10. send, wait for the receipt: SUCCEEDED / FAILED, or UNKNOWN when none arrives in time
 * A process stop while a request is RECEIVED may fall between sending and recording the hash: at startup such a
 * row becomes UNKNOWN and is decided by the forwarder nonce and the signed deadline (never assumed unsent).
 */
import { Router } from "express";
import { getAddress, keccak256 } from "ethers";
import { z } from "zod";
import { currentUser, requireAuth, requireWallet } from "../../auth/middleware.js";
import type { CareerChain } from "../../chain/career.js";
import { chainRead } from "../../chain/employer-roles.js";
import type { ForwardRequest, RelayNetwork } from "../../chain/relay.js";
import { recoverSigner, requestDigest } from "../../chain/relay.js";
import type { RelayConfig } from "../../config/env.js";
import type { RelayRequest, User } from "../../generated/prisma/client.ts";
import { AppError } from "../../http/errors.js";
import { idParam, isUniqueViolation, notFound, parse, type ReviewDeps } from "../common.js";
import type { PostingDeps } from "../postings/routes.js";
import { checkAccept, checkApprove, checkCreateJob, checkHire } from "../postings/relay-checks.js";
import { type CreateJobGate, queueGateProblem } from "../postings/deposit.js";
import { decodeAllowed, decodeRevert, type DecodedCall, isSponsoredRole, isUnattributed, OUTCOME_UNATTRIBUTED, RELAY_RULES, type RelayContracts } from "./policy.js";

export interface RelayDeps extends ReviewDeps {
  net: RelayNetwork;
  contracts: RelayContracts;
  jobs: PostingDeps["jobs"];
  career: CareerChain;
  limits: RelayConfig;
  signatureTtlSeconds: number;
  /** confirmations required before a deposit receipt is trusted (CHAIN_CONFIRMATIONS) */
  confirmations: number;
}

/** A call that passed checks 1-4; createJob carries the draft gate re-checked in the send queue. */
type CheckedCall = DecodedCall & { gate?: CreateJobGate };

const DAY_MS = 24 * 3600 * 1000;
const UNFINISHED = ["RECEIVED", "SUBMITTED", "UNKNOWN"] as const;
/** statuses that spent (or may have spent) the relayer's gas */
const SPENT = ["SUBMITTED", "SUCCEEDED", "FAILED", "UNKNOWN"] as const;

const hex = (bytes?: number) => z.string().regex(bytes === undefined ? /^0x([0-9a-fA-F]{2})*$/ : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));
const uint = z.union([z.string().regex(/^(0|[1-9][0-9]{0,77})$/), z.number().int().nonnegative()]).transform((v) => BigInt(v));
const requestSchema = z.object({
  request: z
    .object({
      from: hex(20),
      to: hex(20),
      value: uint,
      gas: uint,
      deadline: uint,
      data: hex().refine((d) => d.length >= 10, "must contain a function selector"),
      signature: hex(65),
    })
    .strict(),
});

const relayError = (status: number, code: string, message: string) => new AppError(status, code, message);

/**
 * Reference time of a sponsored request's deadline: the later of the latest block time and the server's own
 * clock (seconds). Used only for creating / checking relay signature deadlines; job state (recruiting, work
 * start / end, payment, refund) is always judged by chain time, and the forwarder itself still judges the
 * deadline by block.timestamp.
 */
export function signatureReferenceTime(latestBlockTime: bigint, serverNowMs: number): bigint {
  const server = BigInt(Math.floor(serverNowMs / 1000));
  return latestBlockTime > server ? latestBlockTime : server;
}

/** Serialises the relayer's transactions (DECISIONS.md §9-9: single in-process send queue). */
export class SendQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn);
    this.tail = p.catch(() => undefined);
    return p;
  }
}

export function relayView(r: RelayRequest) {
  return {
    id: r.id,
    function: r.functionName,
    status: r.status,
    signer: r.signer,
    target: r.target,
    forwarderNonce: r.forwarderNonce,
    deadline: r.deadline.toString(),
    attemptCount: r.attemptCount,
    txHash: r.txHash,
    /** block of the receipt: screens read the chain state at or after this block */
    blockNumber: r.blockNumber,
    gasUsed: r.gasUsed,
    gasCostWei: r.gasCostWei,
    failureReason: r.failureReason,
    requestedAt: r.requestedAt.toISOString(),
  };
}

const toJson = (r: ForwardRequest) => JSON.stringify({ ...r, value: r.value.toString(), gas: r.gas.toString(), deadline: r.deadline.toString() });
const fromJson = (s: string): ForwardRequest => {
  const o = JSON.parse(s) as Record<string, string>;
  return { from: o.from, to: o.to, value: BigInt(o.value), gas: BigInt(o.gas), deadline: BigInt(o.deadline), data: o.data, signature: o.signature };
};

export function relayService(deps: RelayDeps) {
  const { db, net } = deps;
  const queue = new SendQueue();

  async function usage(user: User) {
    const since = new Date(deps.now() - DAY_MS);
    const rows = await db.relayRequest.findMany({ where: { userId: user.id, requestedAt: { gte: since }, status: { in: [...SPENT] } }, select: { functionName: true, requestedAt: true }, orderBy: { requestedAt: "asc" } });
    const kindOf = (fn: string) => RELAY_RULES.find((r) => `${r.target}.${r.fn}` === fn)?.kind ?? "general";
    const general = rows.filter((r) => kindOf(r.functionName) === "general");
    const faucet = rows.filter((r) => kindOf(r.functionName) === "faucet");
    const limit = user.role === "EMPLOYER" ? deps.limits.employerDailyLimit : user.role === "WORKER" ? deps.limits.workerDailyLimit : 0;
    // employers need test tokens for every deposit: their faucet calls are unlimited (null); workers keep the limit
    const faucetLimit = user.role === "EMPLOYER" ? null : deps.limits.faucetDailyLimit;
    // when the limit is reached: the moment the oldest counted request leaves the 24 h window
    const nextAt = (list: { requestedAt: Date }[], max: number) => (list.length >= max && list.length > 0 ? new Date(list[list.length - max].requestedAt.getTime() + DAY_MS).toISOString() : null);
    return {
      general: general.length,
      generalLimit: limit,
      generalRemaining: Math.max(0, limit - general.length),
      generalNextAt: nextAt(general, Math.max(limit, 1)),
      faucet: faucet.length,
      faucetLimit,
      faucetAvailable: faucetLimit === null || faucet.length < faucetLimit,
      faucetNextAt: faucetLimit === null ? null : nextAt(faucet, Math.max(faucetLimit, 1)),
    };
  }

  /** Checks 1-4 (no state change). */
  async function validate(user: User, req: ForwardRequest): Promise<CheckedCall> {
    // admin accounts are never sponsored (faucet included); checked before anything else is read
    if (!isSponsoredRole(user.role)) throw relayError(403, "RELAY_NOT_ALLOWED", "Admin accounts are not gas-sponsored; send admin transactions from your own wallet");
    if (user.walletAddress === null || getAddress(req.from) !== getAddress(user.walletAddress)) {
      throw relayError(403, "RELAY_FROM_MISMATCH", "request.from must be your linked wallet");
    }
    if (req.value !== 0n) throw relayError(400, "RELAY_NOT_ALLOWED", "value must be 0");
    const call = decodeAllowed(deps.contracts, req.to, req.data);
    if (call === null) throw relayError(403, "RELAY_NOT_ALLOWED", "This contract or function is not sponsored");
    if (call.rule.role !== "ANY" && call.rule.role !== user.role) throw relayError(403, "RELAY_NOT_ALLOWED", `${call.target}.${call.fn} is not sponsored for this account's role`);
    if (req.gas === 0n || req.gas > call.rule.gasCap) throw relayError(400, "RELAY_GAS_CAP", `gas must be between 1 and ${call.rule.gasCap} for ${call.fn}`);
    const ref = signatureReferenceTime(await chainRead(() => net.latestBlockTime()), deps.now());
    if (req.deadline < ref) throw relayError(400, "RELAY_EXPIRED", "The signed request has expired");
    if (req.deadline > ref + BigInt(deps.signatureTtlSeconds) + 60n) throw relayError(400, "RELAY_DEADLINE", `deadline may be at most ${deps.signatureTtlSeconds} s ahead`);
    const a = call.args;
    const checkDeps = { ...deps, refreshRelay: refresh };
    if (call.target === "JobEscrow" && call.fn === "createJob") {
      const { gate } = await checkCreateJob(checkDeps, user, { wage: a[0], workStart: a[1], workEnd: a[2], workCategoryCode: a[3], termsHash: a[4] });
      return { ...call, gate };
    } else if (call.target === "MockToken" && call.fn === "approve") {
      await checkApprove(checkDeps, user, { spender: a[0], amount: a[1] });
    } else if (call.target === "JobEscrow" && call.fn === "hireWorker") {
      await checkHire(deps, user, { jobId: a[0], worker: a[1] });
    } else if (call.target === "JobEscrow" && call.fn === "acceptHire") {
      await checkAccept(deps, user); // ACTIVE CareerSBT only (base eligibility); career conditions are not re-judged
    } else if (call.target === "CareerSBT" && call.fn === "revokeByHolder") {
      const own = await chainRead(() => deps.career.tokenOf(req.from));
      if (own === 0n || own !== (a[0] as bigint)) throw relayError(403, "RELAY_CHECK_FAILED", "You can only revoke your own CareerSBT");
    }
    return call;
  }

  /** Checks 8-10 inside the send queue; updates the row. */
  async function submit(id: number, req: ForwardRequest, call: CheckedCall): Promise<RelayRequest> {
    return queue.run(async () => {
      const row = await db.relayRequest.findUniqueOrThrow({ where: { id } });
      const reject = async (code: string, reason: string) => {
        await db.relayRequest.update({ where: { id }, data: { status: "REJECTED", failureReason: `${code}: ${reason}` } });
        throw relayError(409, code, reason);
      };
      // checks before sending; a node error here leaves nothing sent: the row is closed (REJECTED), never left RECEIVED
      const checks = async () => {
        if (call.gate !== undefined) {
          const problem = await queueGateProblem(db, row, call.gate);
          if (problem !== null) await reject("DEPOSIT_PENDING", `Not sent: ${problem}`);
        }
        if ((await chainRead(() => net.nonce(req.from))).toString() !== row.forwarderNonce || !(await chainRead(() => net.verify(req)))) {
          await reject("RELAY_SIGNATURE_STALE", "The signed request is no longer valid (used, expired or replaced); sign again");
        }
        const sim = await chainRead(() => net.simulate(req, (to, data) => decodeRevert(deps.contracts, to, data)));
        if (!sim.ok) {
          if (sim.reason.startsWith("ERC2771ForwarderExpiredRequest")) return await reject("RELAY_EXPIRED", `The signed request is expired at the next block's time (${sim.reason}); sign again`);
          return await reject("RELAY_SIMULATION_FAILED", sim.reason);
        }
        const fee = await chainRead(() => net.feeData());
        if (fee.maxFeePerGas > deps.limits.maxFeePerGasWei) await reject("RELAY_FEE_CAP", "Network fees are above the sponsoring cap now; try again later");
        const maxPriorityFeePerGas = fee.maxPriorityFeePerGas > deps.limits.maxPriorityFeePerGasWei ? deps.limits.maxPriorityFeePerGasWei : fee.maxPriorityFeePerGas;
        const maxFeePerGas = fee.maxFeePerGas < maxPriorityFeePerGas ? maxPriorityFeePerGas : fee.maxFeePerGas;
        const gasLimit = (sim.gas * 12n) / 10n; // 20 % headroom over the estimate (the signed gas caps the inner call)
        const worst = gasLimit * maxFeePerGas;
        const since = new Date(deps.now() - DAY_MS);
        const sent = await db.relayRequest.findMany({ where: { requestedAt: { gte: since }, status: { in: [...SPENT] } }, select: { gasCostWei: true, gasLimit: true, maxFeePerGas: true } });
        const spent = sent.reduce((acc, r) => acc + (r.gasCostWei !== null ? BigInt(r.gasCostWei) : BigInt(r.gasLimit ?? "0") * BigInt(r.maxFeePerGas ?? "0")), 0n);
        if (spent + worst > deps.limits.dailyBudgetWei) await reject("RELAY_BUDGET", "The platform's daily sponsoring budget is used up; try again later");
        if ((await chainRead(() => net.relayerBalance())) < worst) await reject("RELAYER_LOW_BALANCE", "The relayer's balance is too low; sponsoring is paused");
        return { gasLimit, maxFeePerGas, maxPriorityFeePerGas };
      };
      let limits: Awaited<ReturnType<typeof checks>>;
      try {
        limits = await checks();
      } catch (e) {
        await db.relayRequest.updateMany({ where: { id, status: "RECEIVED" }, data: { status: "REJECTED", failureReason: `RELAY_UNAVAILABLE: not sent (${(e as Error).message})` } });
        throw e;
      }
      const { gasLimit, maxFeePerGas, maxPriorityFeePerGas } = limits;
      let txHash: string;
      try {
        txHash = await net.send(req, { gasLimit, maxFeePerGas, maxPriorityFeePerGas });
      } catch (e) {
        deps.log("relay send failed", { relayId: id, function: `${call.target}.${call.fn}`, error: (e as Error).message });
        await db.relayRequest.update({ where: { id }, data: { status: "UNKNOWN", failureReason: "send error: the outcome is checked from the forwarder nonce", gasLimit: gasLimit.toString(), maxFeePerGas: maxFeePerGas.toString(), attemptCount: { increment: 1 } } });
        return db.relayRequest.findUniqueOrThrow({ where: { id } });
      }
      await db.relayRequest.update({ where: { id }, data: { status: "SUBMITTED", txHash, gasLimit: gasLimit.toString(), maxFeePerGas: maxFeePerGas.toString(), failureReason: null, attemptCount: { increment: 1 } } });
      const receipt = await net.waitReceipt(txHash, deps.limits.receiptTimeoutMs);
      if (receipt === null) {
        await db.relayRequest.update({ where: { id }, data: { status: "UNKNOWN", failureReason: "no receipt in time" } });
      } else await settle(id, receipt);
      return db.relayRequest.findUniqueOrThrow({ where: { id } });
    });
  }

  async function settle(id: number, receipt: NonNullable<Awaited<ReturnType<RelayNetwork["receipt"]>>>) {
    const row = await db.relayRequest.findUniqueOrThrow({ where: { id } });
    const mine = receipt.executed.find((e) => e.signer.toLowerCase() === row.signer.toLowerCase() && e.nonce.toString() === row.forwarderNonce);
    const ok = receipt.status === 1 && mine !== undefined && mine.success;
    await db.relayRequest.update({
      where: { id },
      data: {
        status: ok ? "SUCCEEDED" : "FAILED",
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
        gasCostWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
        failureReason: ok ? null : receipt.status !== 1 ? "transaction reverted" : "the forwarder did not execute this request successfully",
      },
    });
  }

  /** Re-checks an unclear outcome (never sends). */
  async function refresh(r: RelayRequest): Promise<RelayRequest> {
    if ((r.status !== "SUBMITTED" && r.status !== "UNKNOWN") || isUnattributed(r)) return r;
    if (r.txHash !== null) {
      const receipt = await chainRead(() => net.receipt(r.txHash!));
      if (receipt !== null) {
        await settle(r.id, receipt);
        return db.relayRequest.findUniqueOrThrow({ where: { id: r.id } });
      }
    }
    // no receipt (yet): if the signed nonce is still unused, the request was not executed
    const nonce = await chainRead(() => net.nonce(r.signer));
    if (nonce.toString() === r.forwarderNonce) {
      if (r.deadline < (await chainRead(() => net.latestBlockTime()))) {
        await db.relayRequest.update({ where: { id: r.id }, data: { status: "REJECTED", failureReason: "not executed before the signed deadline" } });
      }
    } else if (r.txHash === null) {
      // the nonce was used, but no transaction of ours is known: the outcome cannot be attributed here. FAILED
      // needs a tx hash (schema check), so it stays UNKNOWN with this reason (final; see OUTCOME_UNATTRIBUTED)
      await db.relayRequest.update({ where: { id: r.id }, data: { status: "UNKNOWN", failureReason: `${OUTCOME_UNATTRIBUTED}; check the on-chain state before acting again` } });
    }
    return db.relayRequest.findUniqueOrThrow({ where: { id: r.id } });
  }

  async function relay(user: User, req: ForwardRequest): Promise<RelayRequest> {
    // a request that was already executed through SlotIn (its digest changed with the nonce, its signature did not)
    const sigHash = keccak256(req.signature).toLowerCase();
    if ((await db.relayRequest.count({ where: { signatureHash: sigHash, status: { in: ["SUCCEEDED", "SUBMITTED", "UNKNOWN"] } } })) > 0) {
      throw relayError(409, "RELAY_ALREADY_USED", "This signed request was already used; sign again");
    }
    const call = await validate(user, req);
    // 5. sequential per user (an unattributable outcome is final: it no longer blocks)
    for (const busy of await db.relayRequest.findMany({ where: { userId: user.id, status: { in: [...UNFINISHED] } } })) {
      const fresh = await refresh(busy);
      if ((UNFINISHED as readonly string[]).includes(fresh.status) && !isUnattributed(fresh)) throw relayError(409, "RELAY_BUSY", "Your previous sponsored request is still being processed");
    }
    // 6. limits
    const u = await usage(user);
    if (call.rule.kind === "general" && u.general >= u.generalLimit) throw relayError(429, "RELAY_LIMIT", `Daily sponsored request limit reached (${u.generalLimit} per 24 h)`);
    if (call.rule.kind === "faucet" && u.faucetLimit !== null && u.faucet >= u.faucetLimit) throw relayError(429, "RELAY_FAUCET_LIMIT", `Faucet limit reached (${u.faucetLimit} per 24 h)`);
    // 7. signature
    const nonce = await chainRead(() => net.nonce(req.from));
    if (recoverSigner(net.domain, req, nonce) !== getAddress(req.from)) {
      if ((await db.relayRequest.count({ where: { signatureHash: sigHash } })) > 0) throw relayError(409, "RELAY_ALREADY_USED", "This signed request was already used; sign again");
      throw relayError(400, "RELAY_INVALID_SIGNATURE", "The signature does not match the request and your current forwarder nonce");
    }
    if (!(await chainRead(() => net.verify(req)))) throw relayError(400, "RELAY_INVALID_REQUEST", "The forwarder refuses this request");
    let row: RelayRequest;
    try {
      row = await db.relayRequest.create({
        data: {
          userId: user.id,
          requestDigest: requestDigest(net.domain, req, nonce),
          signer: getAddress(req.from),
          target: getAddress(req.to),
          forwarderNonce: nonce.toString(),
          deadline: req.deadline,
          functionName: `${call.target}.${call.fn}`,
          signatureHash: sigHash,
          requestJson: toJson(req),
        },
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw relayError(409, "RELAY_DUPLICATE", "This request was already received");
      throw e;
    }
    return submit(row.id, req, call);
  }

  async function retry(user: User, id: number): Promise<RelayRequest> {
    const row = await db.relayRequest.findUnique({ where: { id } });
    if (row === null || row.userId !== user.id) throw notFound();
    if (row.status !== "REJECTED" && row.status !== "FAILED") throw relayError(409, "INVALID_STATE", "Only a rejected or failed request can be retried");
    const req = fromJson(row.requestJson);
    const call = await validate(user, req);
    const busy = (await db.relayRequest.findMany({ where: { userId: user.id, status: { in: [...UNFINISHED] }, id: { not: id } } })).filter((r) => !isUnattributed(r));
    if (busy.length > 0) throw relayError(409, "RELAY_BUSY", "Your previous sponsored request is still being processed");
    const u = await usage(user);
    if (call.rule.kind === "general" && u.general >= u.generalLimit) throw relayError(429, "RELAY_LIMIT", `Daily sponsored request limit reached (${u.generalLimit} per 24 h)`);
    if (call.rule.kind === "faucet" && u.faucetLimit !== null && u.faucet >= u.faucetLimit) throw relayError(429, "RELAY_FAUCET_LIMIT", `Faucet limit reached (${u.faucetLimit} per 24 h)`);
    const done = await db.relayRequest.updateMany({ where: { id, status: row.status }, data: { status: "RECEIVED", failureReason: null, txHash: null, blockNumber: null, gasUsed: null, gasCostWei: null } });
    if (done.count !== 1) throw relayError(409, "INVALID_STATE", "The request changed meanwhile");
    return submit(id, req, call);
  }

  /**
   * Startup: a row left RECEIVED by a stopped process may have been sent just before the stop (the hash is
   * recorded after sending): it becomes UNKNOWN and refresh() decides it — nonce unused after the signed
   * deadline = REJECTED (never executed), nonce used = FAILED "outcome unknown" (checked on chain before acting).
   */
  async function recover() {
    await db.relayRequest.updateMany({ where: { status: "RECEIVED" }, data: { status: "UNKNOWN", failureReason: "server stopped while processing; the outcome is checked from the forwarder nonce" } });
    for (const r of (await db.relayRequest.findMany({ where: { status: { in: ["SUBMITTED", "UNKNOWN"] } } })).filter((x) => !isUnattributed(x))) {
      try {
        await refresh(r);
      } catch (e) {
        deps.log("relay refresh failed (will retry on request)", { relayId: r.id, error: (e as Error).message });
      }
    }
  }

  return { relay, retry, refresh, usage, recover };
}

export function relayRoutes(deps: RelayDeps, service = relayService(deps)): Router {
  const router = Router();
  const { db } = deps;
  const auth = [requireAuth(deps), requireWallet()];

  router.post("/relay", ...auth, async (req, res) => {
    const { request } = parse(requestSchema, req.body);
    const r = await service.relay(currentUser(res), request);
    res.status(r.status === "SUCCEEDED" ? 200 : 202).json({ relay: relayView(r) });
  });

  router.get("/relay/requests", ...auth, async (_req, res) => {
    const rows = await db.relayRequest.findMany({ where: { userId: currentUser(res).id }, orderBy: { id: "desc" }, take: 50 });
    res.json({ requests: rows.map(relayView) });
  });

  router.get("/relay/requests/:id", ...auth, async (req, res) => {
    const r = await db.relayRequest.findUnique({ where: { id: idParam(req) } });
    if (r === null || r.userId !== currentUser(res).id) throw notFound();
    res.json({ relay: relayView(await service.refresh(r)) });
  });

  router.post("/relay/requests/:id/retry", ...auth, async (req, res) => {
    const r = await service.retry(currentUser(res), idParam(req));
    res.status(r.status === "SUCCEEDED" ? 200 : 202).json({ relay: relayView(r) });
  });

  router.get("/relay/limits", ...auth, async (_req, res) => {
    const u = await service.usage(currentUser(res));
    res.json({
      usage: u,
      gasCaps: Object.fromEntries(RELAY_RULES.map((r) => [`${r.target}.${r.fn}`, { gasCap: r.gasCap.toString(), kind: r.kind, role: r.role, label: r.label }])),
      maxFeePerGasWei: deps.limits.maxFeePerGasWei.toString(),
      signatureTtlSeconds: deps.signatureTtlSeconds,
      forwarder: deps.net.forwarder,
      relayer: deps.net.relayer,
    });
  });

  return router;
}
