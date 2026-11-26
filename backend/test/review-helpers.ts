/** Stage 9 test helpers: users with tokens, multipart requests, fictitious evidence files. */
import fs from "node:fs/promises";
import { Wallet } from "ethers";
import { issueToken } from "../src/auth/jwt.ts";
import type { Db } from "../src/db/client.ts";
import type { Role } from "../src/generated/prisma/client.ts";
import { bearer, type Json, TEST_JWT_SECRET, type TestApi } from "./helpers.ts";

export interface TestUser {
  id: number;
  token: string;
  wallet: string | null;
  headers: Record<string, string>;
}

/**
 * A user row with a signed token (no bcrypt / login round trip). wallet: true = random linked wallet.
 * The token is issued at nowMs, by default one minute ago: the test app's clock is fixed when the app
 * starts, and a token issued later than that clock (iat > now) is refused.
 */
export async function makeUser(db: Db, email: string, role: Role, opts: { wallet?: boolean | string; nowMs?: number } = {}): Promise<TestUser> {
  const wallet = opts.wallet === undefined || opts.wallet === true ? Wallet.createRandom().address : opts.wallet === false ? null : opts.wallet;
  const user = await db.user.create({
    data: { email, passwordHash: "x", role, walletAddress: wallet, walletLinkedAt: wallet === null ? null : new Date() },
  });
  const { token } = issueToken(user.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 7200 }, Math.floor((opts.nowMs ?? Date.now() - 60_000) / 1000));
  return { id: user.id, token, wallet, headers: bearer(token) };
}

export const PDF = Buffer.from("%PDF-1.4\n% fictitious demo evidence\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n");
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake png body")]);
export const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake jpeg body")]);
export const NOT_A_DOCUMENT = Buffer.from("MZ this is not a pdf");

/** A file of `size` bytes that starts like a PDF. */
export const bigPdf = (size: number) => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(size - 9, 0x20)]);

export interface Part {
  field: string;
  data: Buffer;
  name?: string;
  type?: string;
}

/** Sends a multipart/form-data request. */
export async function sendForm(
  api: TestApi,
  path: string,
  user: TestUser | null,
  fields: Record<string, string>,
  files: Part[],
): Promise<{ status: number; body: Json; headers: Headers }> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field, new Blob([new Uint8Array(f.data)], { type: f.type ?? "application/pdf" }), f.name ?? "../../etc/passwd.pdf");
  const res = await fetch(`${api.base}${path}`, { method: "POST", headers: user?.headers ?? {}, body: fd });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), headers: res.headers };
}

/**
 * Sends a multipart body as a stream WITHOUT Content-Length (chunked transfer encoding), 1 MB per chunk.
 * `preamble` bytes are sent before the first boundary (ignored by multipart parsers, but counted as raw
 * request bytes).
 */
export async function sendChunked(
  api: TestApi,
  path: string,
  user: TestUser,
  fields: Record<string, string>,
  files: Part[],
  preamble = 0,
): Promise<{ status: number; body: Json; headers: Headers }> {
  const boundary = `----slotin${Date.now()}`;
  const pieces: Buffer[] = [];
  if (preamble > 0) pieces.push(Buffer.alloc(preamble, 0x41), Buffer.from("\r\n"));
  for (const [k, v] of Object.entries(fields)) {
    pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const f of files) {
    pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="x.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), f.data, Buffer.from("\r\n"));
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`));
  const all = Buffer.concat(pieces);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= all.length) return controller.close();
      controller.enqueue(new Uint8Array(all.subarray(offset, offset + 1024 * 1024)));
      offset += 1024 * 1024;
    },
  });
  const res = await fetch(`${api.base}${path}`, {
    method: "POST",
    headers: { ...user.headers, "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
    duplex: "half",
  } as RequestInit);
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), headers: res.headers };
}

/** Files currently in the store's evidence and temp directories. */
export async function storedFiles(api: TestApi) {
  const list = async (dir: string) => (await fs.readdir(dir).catch(() => [] as string[])).sort();
  return { evidence: await list(api.store.fileDir), tmp: await list(api.store.tmpDir) };
}

/** Fictitious business numbers with valid check digits (not real businesses). */
export const BN = { a: "123-45-67891", b: "111-11-11119", c: "999-99-99997" } as const;

export const workplaceFields = (over: Record<string, string> = {}) => ({
  name: "슬롯인 데모 카페",
  businessNumber: BN.a,
  address: "서울특별시 가상구 데모로 1",
  workCategoryCode: "1",
  ...over,
});

export const careerFields = (over: Record<string, string> = {}) => ({
  workplaceName: "데모 편의점",
  businessNumber: BN.b,
  workCategoryCode: "3",
  startDate: "2025-01-01",
  endDate: "2025-03-31",
  ...over,
});

export const doc = (data: Buffer = PDF, field = "document"): Part => ({ field, data });
