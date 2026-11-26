/**
 * Access control middleware (stage 8):
 *  requireAuth      Authorization: Bearer <JWT>; the user is loaded from the database on every request,
 *                   so the current role and wallet state apply and deleted users are refused (401)
 *  requireRole      the user's role is one of the given roles (403)
 *  requireWallet    the user has linked a wallet (403)
 * Workplace access (owner + approved workplace + on-chain employer role) is checked per workplace by
 * requireApprovedWorkplace in modules/workplaces/service.ts (stage 9).
 */
import type { NextFunction, Request, Response } from "express";
import type { Db } from "../db/client.js";
import type { Role, User } from "../generated/prisma/client.ts";
import { AppError } from "../http/errors.js";
import { verifyToken } from "./jwt.js";

export interface AuthDeps {
  db: Db;
  jwtSecret: string;
  /** server time in milliseconds */
  now: () => number;
}

const unauthenticated = () => new AppError(401, "UNAUTHENTICATED", "A valid access token is required");

/** The authenticated user (set by requireAuth). */
export function currentUser(res: Response): User {
  const user = res.locals.user as User | undefined;
  if (user === undefined) throw unauthenticated();
  return user;
}

export function requireAuth(deps: AuthDeps) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(req.get("authorization") ?? "");
    if (match === null) throw unauthenticated();
    const userId = verifyToken(match[1], deps.jwtSecret, Math.floor(deps.now() / 1000));
    if (userId === null) throw unauthenticated();
    const user = await deps.db.user.findUnique({ where: { id: userId } });
    if (user === null) throw unauthenticated(); // deleted user
    res.locals.user = user;
    next();
  };
}

export function requireRole(...roles: Role[]) {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (!roles.includes(currentUser(res).role)) throw new AppError(403, "FORBIDDEN", "This account's role may not use this API");
    next();
  };
}

export function requireWallet() {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (currentUser(res).walletAddress === null) throw new AppError(403, "WALLET_REQUIRED", "Link a wallet to this account first");
    next();
  };
}

/** Public view of a user: never includes the password hash. */
export function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    walletAddress: user.walletAddress,
    walletLinkedAt: user.walletLinkedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}
