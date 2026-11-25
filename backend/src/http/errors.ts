import type { NextFunction, Request, Response } from "express";
import { ChainTimeUnavailableError } from "../chain/time.js";

/** An error with a status and a stable code that is safe to show to clients. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function notFound(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, "NOT_FOUND", `No route for ${req.method} ${req.path}`));
}

/**
 * Error responses are always `{ error: { code, message } }`. Unexpected errors are logged on the
 * server and returned as a generic 500 without details (no stack traces, URLs or keys).
 */
export function errorHandler(log: (message: string, error: unknown) => void) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof ChainTimeUnavailableError) {
      res.status(503).json({ error: { code: "CHAIN_UNAVAILABLE", message: "The blockchain node is not reachable" } });
      return;
    }
    const e = err as { type?: string; status?: number };
    if (e?.type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } });
      return;
    }
    log("unhandled error", err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  };
}
