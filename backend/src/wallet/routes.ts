/**
 * Wallet linking (stage 8): POST /wallet/nonce, POST /wallet/link. Logged-in users without a wallet only.
 * One wallet per account and one account per wallet (DB unique constraint), checksum addresses, no
 * change / unlink / recovery. The zero address and the relayer address cannot be linked. A wallet-link
 * signature is not a transaction and costs no gas.
 *
 * Nonces: 128-bit random (32 hex characters), bound to the user, the requested address and the stored
 * message, valid for WALLET_NONCE_TTL_SECONDS of server time. Issuing a new nonce marks the user's unused
 * nonces as used (in the same transaction). A link attempt consumes the nonce with a conditional update
 * of the user's own unused, unexpired nonce, committed on its own before the signature is checked, so a
 * failed check cannot roll the consumption back and nobody can consume another user's nonce. The
 * consumption is the decision point: a request that consumed its nonce before a new one was issued may
 * still complete. Linking marks all of the user's remaining unused nonces as used in the same
 * transaction, and issuing re-checks inside its transaction that the account has no wallet yet, so no
 * usable nonce remains once a wallet is linked.
 */
import { randomBytes } from "node:crypto";
import { Router } from "express";
import { getAddress, isAddress, ZeroAddress } from "ethers";
import { z } from "zod";
import { invalidBody, rateLimited } from "../auth/routes.js";
import { currentUser, publicUser, requireAuth } from "../auth/middleware.js";
import { WindowCounter } from "../auth/rate-limit.js";
import type { Db } from "../db/client.js";
import { AppError } from "../http/errors.js";
import { buildLinkMessage, verifyLinkSignature } from "./link-message.js";

export interface WalletDeps {
  db: Db;
  jwtSecret: string;
  appOrigin: string;
  chainId: number;
  relayerAddress: string;
  walletNonceTtlSeconds: number;
  rateLimit: { windowSeconds: number; walletNonceUser: number };
  now: () => number;
  /**
   * Test-only pause points to force request interleavings (never set by createApp):
   * beforeIssue runs after authentication, before the issuing transaction; afterConsume runs right
   * after a link request consumed its nonce, before the signature check.
   */
  testHooks?: { beforeIssue?: () => Promise<void>; afterConsume?: () => Promise<void> };
}

const nonceBody = z.object({
  address: z
    .string()
    .refine((a) => /^0x[0-9a-fA-F]{40}$/.test(a) && isAddress(a), "must be an Ethereum address (0x + 40 hex, valid checksum if mixed case)"),
});
const linkNonce = z.object({ nonce: z.string().regex(/^[0-9a-f]{32}$/, "must be a nonce issued by POST /wallet/nonce") });
const linkSignature = z.object({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "must be a 65-byte signature (0x + 130 hex)") });

const alreadyLinked = () => new AppError(409, "WALLET_ALREADY_LINKED", "This account already has a linked wallet");
const walletTaken = () => new AppError(409, "WALLET_TAKEN", "This wallet is linked to another account");
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

export function walletRoutes(deps: WalletDeps) {
  const nonceLimit = new WindowCounter(deps.rateLimit.walletNonceUser, deps.rateLimit.windowSeconds * 1000, deps.now);
  const notAllowed = (address: string) => address === ZeroAddress || address === getAddress(deps.relayerAddress);
  const router = Router();
  router.use("/wallet", requireAuth(deps));

  router.post("/wallet/nonce", async (req, res) => {
    const user = currentUser(res);
    const wait = nonceLimit.hit(`user:${user.id}`);
    if (wait > 0) rateLimited(res, wait);
    if (user.walletAddress !== null) throw alreadyLinked();
    const parsed = nonceBody.safeParse(req.body);
    if (!parsed.success) throw invalidBody(parsed.error);
    const address = getAddress(parsed.data.address);
    if (notAllowed(address)) throw new AppError(400, "ADDRESS_NOT_ALLOWED", "This address cannot be linked to an account");

    const issuedAt = new Date(deps.now());
    const expiresAt = new Date(issuedAt.getTime() + deps.walletNonceTtlSeconds * 1000);
    const nonce = randomBytes(16).toString("hex");
    const message = buildLinkMessage({ appOrigin: deps.appOrigin, chainId: deps.chainId, userId: user.id, address, nonce, issuedAt, expiresAt });
    await deps.testHooks?.beforeIssue?.();
    await deps.db.$transaction(async (tx) => {
      // re-read inside the transaction: a link may have completed after requireAuth loaded the user
      const fresh = await tx.user.findUnique({ where: { id: user.id }, select: { walletAddress: true } });
      if (fresh === null || fresh.walletAddress !== null) throw alreadyLinked();
      await tx.walletNonce.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: issuedAt } });
      await tx.walletNonce.create({ data: { userId: user.id, address, message, nonce, expiresAt } });
    });
    res.status(201).json({ address, nonce, message, issuedAt: issuedAt.toISOString(), expiresAt: expiresAt.toISOString() });
  });

  router.post("/wallet/link", async (req, res) => {
    const user = currentUser(res);
    const parsedNonce = linkNonce.safeParse(req.body);
    if (!parsedNonce.success) throw invalidBody(parsedNonce.error);
    const { nonce } = parsedNonce.data;
    const now = new Date(deps.now());

    // consume first (own statement, not part of a transaction that could roll back)
    const consumed = await deps.db.walletNonce.updateMany({
      where: { nonce, userId: user.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (consumed.count !== 1) throw new AppError(400, "INVALID_NONCE", "The nonce is unknown, expired or already used");
    await deps.testHooks?.afterConsume?.();
    const stored = await deps.db.walletNonce.findUniqueOrThrow({ where: { nonce } });

    const parsedSignature = linkSignature.safeParse(req.body);
    if (!parsedSignature.success) throw invalidBody(parsedSignature.error);
    const valid = await verifyLinkSignature(stored, parsedSignature.data.signature, { appOrigin: deps.appOrigin, chainId: deps.chainId }, now);
    if (!valid) throw new AppError(400, "INVALID_SIGNATURE", "The signature does not match the issued message and address");

    const address = getAddress(stored.address);
    if (notAllowed(address)) throw new AppError(400, "ADDRESS_NOT_ALLOWED", "This address cannot be linked to an account");
    const owner = await deps.db.user.findUnique({ where: { walletAddress: address }, select: { id: true } });
    if (owner !== null && owner.id !== user.id) throw walletTaken();

    try {
      await deps.db.$transaction(async (tx) => {
        // conditional: only an account that has no wallet yet (concurrent links of one account)
        const linked = await tx.user.updateMany({
          where: { id: user.id, walletAddress: null },
          data: { walletAddress: address, walletLinkedAt: now },
        });
        if (linked.count !== 1) throw alreadyLinked();
        // nonces issued while this request was being checked can no longer be used
        await tx.walletNonce.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw walletTaken(); // the same wallet linked concurrently by another account
      throw e;
    }
    res.json({ user: publicUser(await deps.db.user.findUniqueOrThrow({ where: { id: user.id } })) });
  });

  return router;
}
