/** Shared pieces of the stage 9 review APIs (workplaces, external careers, evidence files). */
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { invalidBody, rateLimited } from "../auth/routes.js";
import { currentUser } from "../auth/middleware.js";
import type { WindowCounter } from "../auth/rate-limit.js";
import type { EmployerRoles } from "../chain/employer-roles.js";
import type { Db } from "../db/client.js";
import type { EvidenceFile } from "../generated/prisma/client.ts";
import { AppError } from "../http/errors.js";
import type { EvidenceStore } from "../storage/evidence.js";
import { normalizeBusinessNumber } from "./workplaces/business-number.js";

export interface ReviewDeps {
  db: Db;
  jwtSecret: string;
  now: () => number;
  roles: EmployerRoles;
  store: EvidenceStore;
  /** upload requests per user and window (shared by all upload endpoints) */
  uploadLimit: WindowCounter;
  log: (message: string, detail: unknown) => void;
  /** Test-only pause points to force request interleavings (never set by createApp). */
  testHooks?: { beforeRevokeTransaction?: () => Promise<void> };
}

/** Text field: trimmed, 1..max characters (Unicode code points). */
export const text = (max: number) =>
  z
    .string()
    .transform((s) => s.trim())
    .refine((s) => s.length > 0, "is required")
    .refine((s) => [...s].length <= max, `must be at most ${max} characters`);

export const reasonBody = z.object({ reason: text(500) });

export const workCategoryCode = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === "number" ? v : /^[0-9]+$/.test(v.trim()) ? Number(v.trim()) : NaN))
  .pipe(z.number().int().min(1, "must be a work category code 1..5").max(5, "must be a work category code 1..5"));

export const businessNumber = z
  .string()
  .max(20)
  .transform((s, ctx) => {
    const n = normalizeBusinessNumber(s);
    if (n === null) {
      ctx.addIssue({ code: "custom", message: "must be a business registration number (10 digits, valid check digit)" });
      return z.NEVER;
    }
    return n;
  });

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) throw invalidBody(parsed.error);
  return parsed.data;
}

/** Positive integer route parameter, else 404. */
export function idParam(req: Request, name = "id"): number {
  const raw = req.params[name];
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,9}$/.test(raw)) throw new AppError(404, "NOT_FOUND", "Not found");
  return Number(raw);
}

/** D13: upload requests per user per window (RATE_LIMIT_WINDOW_SECONDS, default 15 min). */
export function limitUploads(limit: WindowCounter) {
  return (_req: Request, res: Response, next: NextFunction) => {
    const wait = limit.hit(`user:${currentUser(res).id}`);
    if (wait > 0) rateLimited(res, wait);
    next();
  };
}

export const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

export const notFound = () => new AppError(404, "NOT_FOUND", "Not found");
export const invalidState = (message: string) => new AppError(409, "INVALID_STATE", message);

/** Evidence metadata shown to the submitter and admins (never the storage path). */
export const evidenceView = (f: EvidenceFile) => ({
  id: f.id,
  mimeType: f.mimeType,
  sizeBytes: f.sizeBytes,
  sha256: f.sha256,
  createdAt: f.createdAt.toISOString(),
  deletedAt: f.deletedAt?.toISOString() ?? null,
  purgedAt: f.purgedAt?.toISOString() ?? null,
});

export const iso = (d: Date | null) => d?.toISOString() ?? null;
