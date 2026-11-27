/**
 * HTTP security headers for every backend response (DECISIONS.md §16, security). The backend only serves JSON,
 * PDF downloads, evidence file downloads and (development) encrypted IPFS objects: nothing is meant to be
 * rendered as a page or framed, so the policy denies everything. Routes may override Cache-Control (the
 * immutable IPFS objects do). No library: the values are fixed here.
 * Not set here (the hosting / reverse proxy sets them at deployment): Strict-Transport-Security (HTTPS only),
 * and the headers of the static frontend pages (index.html, verify.html) — see PRE_RELEASE_TEST_PLAN.md.
 */
import type { NextFunction, Request, Response } from "express";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  // API responses carry personal data: never cached unless a route says otherwise
  "Cache-Control": "no-store",
};

export function securityHeaders() {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.set(SECURITY_HEADERS);
    next();
  };
}
