/**
 * Evidence file storage (stage 9): workplace and external career evidence, on the local disk only
 * (STORAGE_DIR, git-ignored; never in Git or on the blockchain). No encryption and no retention system in
 * the MVP: demo data must be fictitious.
 *
 *  - multipart/form-data via multer into STORAGE_DIR/tmp under random names (client file names are never
 *    used or stored)
 *  - limits: 10 MB per file, a per-endpoint file count, 30 MB for the evidence files of one request, and
 *    separately 30 MB + 256 KB for the raw request body (multipart boundaries, headers, text fields). Both
 *    totals are enforced while the body is being received (also for chunked requests without
 *    Content-Length): the upload stops as soon as a total is exceeded, the rest of the body is discarded
 *    without being stored, and every temporary file is removed. A declared Content-Length above the raw
 *    limit is refused before reading
 *  - type check by magic bytes only: PDF (%PDF-), PNG (8-byte signature), JPEG (FF D8 FF). The declared
 *    MIME type and the extension are ignored. LIMITATION: this only identifies the format; it does not
 *    prove the file is safe or that its content is a valid, unaltered document
 *  - SHA-256 of each file, then a move to STORAGE_DIR/evidence/<32 hex>.<ext>
 *  - cleanup: temporary files are always removed; moved files are removed unless the request committed
 *    its database rows (Upload.commit()), so a stored file referenced by the database is never deleted
 *    by the cleanup
 *  - deletion: logical (EvidenceFile.deletedAt, access blocked) and physical (unlink, purgedAt) are
 *    separate steps; a failed unlink is logged with the file id and storage name for manual cleanup
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { Transform } from "node:stream";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import multer from "multer";
import { AppError } from "../http/errors.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
/** room for multipart boundaries, headers and the text fields on top of the file bytes */
export const MULTIPART_OVERHEAD_BYTES = 256 * 1024;
/** limit of the raw multipart body */
export const MAX_REQUEST_BYTES = MAX_TOTAL_BYTES + MULTIPART_OVERHEAD_BYTES;

const filesTooLarge = () =>
  new AppError(413, "UPLOAD_TOO_LARGE", `All files of a request may be at most ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
const requestTooLarge = () =>
  new AppError(413, "REQUEST_TOO_LARGE", `The request body may be at most ${MAX_REQUEST_BYTES} bytes`);

/** Pass-through stream that fails with `error()` once more than `limit` bytes went through it. */
function byteLimit(limit: number, error: () => Error, counter: { bytes: number }) {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      counter.bytes += chunk.length;
      if (counter.bytes > limit) cb(error());
      else cb(null, chunk);
    },
  });
}
const STORAGE_NAME = /^[0-9a-f]{32}\.(pdf|jpg|png)$/;

export interface StoredFile {
  storageName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/** Detects PDF / PNG / JPEG from the first bytes; null for anything else. */
export function sniffType(head: Uint8Array): { mimeType: string; ext: "pdf" | "png" | "jpg" } | null {
  const starts = (sig: number[]) => head.length >= sig.length && sig.every((b, i) => head[i] === b);
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return { mimeType: "application/pdf", ext: "pdf" };
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mimeType: "image/png", ext: "png" };
  if (starts([0xff, 0xd8, 0xff])) return { mimeType: "image/jpeg", ext: "jpg" };
  return null;
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function removeQuietly(file: string): Promise<void> {
  await fs.rm(file, { force: true });
}

const randomName = () => randomBytes(16).toString("hex");

function uploadError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof multer.MulterError) {
    switch (e.code) {
      case "LIMIT_FILE_SIZE":
        return new AppError(413, "FILE_TOO_LARGE", `Each file may be at most ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      case "LIMIT_FILE_COUNT":
        return new AppError(400, "TOO_MANY_FILES", "Too many files in this request");
      case "LIMIT_UNEXPECTED_FILE":
        return new AppError(400, "UNEXPECTED_FILE", `Unexpected file field${e.field ? ` "${e.field}"` : ""}`);
      default:
        return new AppError(400, "VALIDATION_ERROR", "The multipart form has too many or too large fields");
    }
  }
  return new AppError(400, "INVALID_MULTIPART", "The multipart form could not be read");
}

/** The files of one request, from receipt to commit or cleanup. */
export class Upload {
  files: Express.Multer.File[] = [];
  private readonly temps: string[] = [];
  private readonly moved: string[] = [];
  private committed = false;

  constructor(private readonly store: EvidenceStore) {}

  /** @internal temp file name chosen for an incoming part */
  track(name: string) {
    this.temps.push(path.join(this.store.tmpDir, name));
  }

  /**
   * Checks the type of every file (magic bytes; `pdfOnly` accepts PDF only), hashes it and moves it into
   * the evidence directory.
   */
  async promote(opts: { pdfOnly?: boolean } = {}): Promise<StoredFile[]> {
    const out: StoredFile[] = [];
    for (const f of this.files) {
      const type = sniffType(await readHead(f.path, 8));
      if (type === null || (opts.pdfOnly === true && type.ext !== "pdf")) {
        throw new AppError(415, "UNSUPPORTED_FILE", opts.pdfOnly === true ? "Only PDF files are accepted" : "Only PDF, JPG and PNG files are accepted");
      }
      const sha256 = await sha256File(f.path);
      const storageName = `${randomName()}.${type.ext}`;
      const dest = this.store.pathOf(storageName);
      await fs.rename(f.path, dest);
      this.moved.push(dest);
      out.push({ storageName, mimeType: type.mimeType, sizeBytes: f.size, sha256 });
    }
    return out;
  }

  /** Call right after the database rows referencing the moved files were committed. */
  commit() {
    this.committed = true;
  }

  /** Always call (finally): removes temporary files, and the moved files unless committed. */
  async cleanup(): Promise<void> {
    await Promise.all(this.temps.map(removeQuietly));
    if (!this.committed) await Promise.all(this.moved.map(removeQuietly));
  }
}

export class EvidenceStore {
  readonly tmpDir: string;
  readonly fileDir: string;
  private ready?: Promise<void>;

  constructor(readonly root: string) {
    this.tmpDir = path.join(root, "tmp");
    this.fileDir = path.join(root, "evidence");
  }

  private ensureDirs() {
    this.ready ??= Promise.all([fs.mkdir(this.tmpDir, { recursive: true }), fs.mkdir(this.fileDir, { recursive: true })]).then(() => {});
    return this.ready;
  }

  /** Absolute path of a stored file; refuses anything that is not a generated storage name. */
  pathOf(storageName: string): string {
    if (!STORAGE_NAME.test(storageName)) throw new Error("invalid storage name");
    const full = path.resolve(this.fileDir, storageName);
    if (path.dirname(full) !== path.resolve(this.fileDir)) throw new Error("invalid storage name");
    return full;
  }

  /**
   * Receives the multipart files of field `field` (between min and max files). Text fields end up in
   * req.body as strings. Throws AppError (and leaves no file behind) on any limit or format problem.
   */
  async receive(req: Request, res: Response, opts: { field: string; min: number; max: number }): Promise<Upload> {
    await this.ensureDirs();
    if (!req.is("multipart/form-data")) throw new AppError(400, "MULTIPART_REQUIRED", "Send the form as multipart/form-data");
    const declared = Number(req.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
      req.resume(); // discard the body so the client receives the response
      throw requestTooLarge();
    }
    const upload = new Upload(this);
    const disk = multer.diskStorage({
      destination: this.tmpDir,
      filename: (_req, _file, cb) => {
        const name = randomName();
        upload.track(name);
        cb(null, name);
      },
    });
    // sum of the evidence file bytes, counted while each file is written
    const fileBytes = { bytes: 0 };
    const storage: multer.StorageEngine = {
      _handleFile(r, file, cb) {
        const counted = file.stream.pipe(byteLimit(MAX_TOTAL_BYTES, filesTooLarge, fileBytes));
        file.stream.on("error", (e) => counted.destroy(e));
        disk._handleFile(r, { ...file, stream: counted } as Express.Multer.File, cb);
      },
      _removeFile: (r, file, cb) => disk._removeFile(r, file, cb),
    };
    // raw body bytes (files + multipart overhead), counted before the parser sees them (multer 2.5
    // streamHandler option; not declared in @types/multer 2.3)
    const streamHandler = (r: Request, busboy: NodeJS.WritableStream & { emit(e: string, err: Error): boolean }) => {
      const counter = byteLimit(MAX_REQUEST_BYTES, requestTooLarge, { bytes: 0 });
      const detach = () => {
        originalUnpipe(counter);
        counter.unpipe(busboy as NodeJS.WritableStream as never);
      };
      // multer stops the parser on any abort with req.unpipe(busboy) and then drains req; with the
      // counter in between, that call must detach the counter instead, or req would stall
      const originalUnpipe = r.unpipe.bind(r);
      r.unpipe = ((dest?: NodeJS.WritableStream) => {
        if (dest === busboy) detach();
        else originalUnpipe(dest);
        return r;
      }) as typeof r.unpipe;
      counter.on("error", (e) => {
        detach();
        busboy.emit("error", e); // multer aborts, removes its files and drains the rest of the body
      });
      r.pipe(counter).pipe(busboy);
    };
    const middleware = multer({
      storage,
      limits: { fileSize: MAX_FILE_BYTES, files: opts.max, fields: 10, fieldSize: 4096, fieldNameSize: 64, parts: opts.max + 10 },
      streamHandler,
    } as multer.Options).array(opts.field, opts.max);
    try {
      await new Promise<void>((resolve, reject) => middleware(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
      upload.files = (req.files as Express.Multer.File[] | undefined) ?? [];
      const total = upload.files.reduce((sum, f) => sum + f.size, 0);
      if (total > MAX_TOTAL_BYTES) throw filesTooLarge(); // defensive; already enforced while receiving
      if (upload.files.length < opts.min) {
        throw new AppError(400, "VALIDATION_ERROR", `Invalid request: ${opts.field}: at least ${opts.min} file(s) required`);
      }
      return upload;
    } catch (e) {
      await upload.cleanup();
      throw uploadError(e);
    }
  }

  /** Physically deletes a stored file. True if it is gone (also when it was already missing). */
  async purge(storageName: string): Promise<boolean> {
    try {
      await fs.unlink(this.pathOf(storageName));
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
}
