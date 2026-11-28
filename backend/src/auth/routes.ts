/**
 * Accounts (stage 8): POST /auth/signup, POST /auth/login, GET /auth/me.
 *  - email + password; the email is trimmed and lower-cased and is only a login identifier (no
 *    verification mail, no proof of ownership or identity); one account per email
 *  - public signup creates WORKER or EMPLOYER accounts only (ADMIN accounts come from the stage 10 seed);
 *    one role per account, no role change. An EMPLOYER account may apply for business approval (stage 9)
 *    but gets no employer rights, on-chain or off-chain, by signing up
 *  - signup issues no token: the user logs in separately. No password reset.
 *  - login: the same 401 for an unknown email and a wrong password (dummy bcrypt comparison for unknown
 *    emails); in-memory limits per email (failed logins; an attempt in progress counts until it
 *    succeeds) and per client IP (all login requests) -> 429
 */
import { type Request, type Response, Router } from "express";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { AppError } from "../http/errors.js";
import { issueToken } from "./jwt.js";
import { currentUser, publicUser, requireAuth } from "./middleware.js";
import { hashPassword, passwordProblem, verifyPassword } from "./password.js";
import { WindowCounter } from "./rate-limit.js";

export interface AccountDeps {
  db: Db;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
  rateLimit: { windowSeconds: number; loginEmailFailures: number; loginIp: number; signupIp: number };
  now: () => number;
}

/** sign-up email rule (also used by the operator's admin account CLI) */
export const emailSchema = z
  .string()
  .max(320)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.email().max(254));

const email = emailSchema;

const signupBody = z.object({
  email,
  password: z.string().superRefine((p, ctx) => {
    const problem = passwordProblem(p);
    if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
  }),
  role: z.enum(["WORKER", "EMPLOYER"]),
});

// login only checks the shape; the password rules apply at signup (an over-long password just fails)
const loginBody = z.object({ email: z.string().max(320).transform((s) => s.trim().toLowerCase()), password: z.string().max(1024) });

/** Request body validation error that names the fields, never echoing their values. */
export function invalidBody(error: z.ZodError): AppError {
  const fields = [...new Set(error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`))];
  return new AppError(400, "VALIDATION_ERROR", `Invalid request: ${fields.join("; ")}`);
}

/**
 * Client address for the IP limits. Without TRUST_PROXY this is the TCP peer address (Express "trust proxy"
 * off: req.ip is the socket address and X-Forwarded-For is ignored). With TRUST_PROXY (e.g. Nginx on
 * loopback), Express reads X-Forwarded-For from the right and stops at the first address that is not a trusted
 * proxy, so entries a client adds in front of the header are never used.
 */
export const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "unknown";

export function rateLimited(res: Response, seconds: number): never {
  res.set("Retry-After", String(seconds));
  throw new AppError(429, "RATE_LIMITED", "Too many requests; try again later");
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

export function accountRoutes(deps: AccountDeps) {
  const windowMs = deps.rateLimit.windowSeconds * 1000;
  const limits = {
    loginIp: new WindowCounter(deps.rateLimit.loginIp, windowMs, deps.now),
    loginEmail: new WindowCounter(deps.rateLimit.loginEmailFailures, windowMs, deps.now),
    signupIp: new WindowCounter(deps.rateLimit.signupIp, windowMs, deps.now),
  };
  const router = Router();

  router.post("/auth/signup", async (req, res) => {
    const wait = limits.signupIp.hit(clientIp(req));
    if (wait > 0) rateLimited(res, wait);
    const parsed = signupBody.safeParse(req.body);
    if (!parsed.success) throw invalidBody(parsed.error);
    const { email, password, role } = parsed.data;
    if (await deps.db.user.findUnique({ where: { email }, select: { id: true } })) {
      throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
    }
    const passwordHash = await hashPassword(password);
    try {
      const user = await deps.db.user.create({ data: { email, passwordHash, role } });
      res.status(201).json({ user: publicUser(user) });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
      throw e;
    }
  });

  router.post("/auth/login", async (req, res) => {
    const ipWait = limits.loginIp.hit(clientIp(req));
    if (ipWait > 0) rateLimited(res, ipWait);
    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) throw invalidBody(parsed.error);
    const { email, password } = parsed.data;
    // the attempt is counted as a failure before the (slow) password check and taken back on success,
    // so concurrent attempts cannot all pass the check before the failures are counted
    const attempt = limits.loginEmail.acquire(email);
    if (attempt.wait > 0) rateLimited(res, attempt.wait);

    const user = await deps.db.user.findUnique({ where: { email } });
    const ok = await verifyPassword(password, user?.passwordHash ?? null);
    if (!ok || user === null) throw new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
    attempt.release();
    const { token, expiresAt } = issueToken(
      user.id,
      { secret: deps.jwtSecret, expiresInSeconds: deps.jwtExpiresInSeconds },
      Math.floor(deps.now() / 1000),
    );
    res.json({ token, tokenType: "Bearer", expiresAt, user: publicUser(user) });
  });

  router.get("/auth/me", requireAuth(deps), (_req, res) => {
    res.json({ user: publicUser(currentUser(res)) });
  });

  return router;
}
