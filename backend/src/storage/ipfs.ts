/**
 * IPFS storage of encrypted career objects (DECISIONS.md §15.5). Only ciphertext objects are stored.
 * CidStore is the adapter the issuance flow uses; a pinning-service adapter is added when its key exists.
 *
 * MemoryCidStore (development and tests): objects live in this process only and are LOST ON RESTART. Its
 * CIDs are CIDv1 raw-codec sha2-256 (base32, "bafkrei..."), i.e. what IPFS assigns to a single raw block,
 * so a real node would return the same CID for objects up to one block. The backend serves them read-only
 * at GET /ipfs/:cid as a stand-in gateway.
 */
import { createHash } from "node:crypto";

export interface CidStore {
  readonly kind: string;
  put(bytes: Uint8Array): Promise<string>;
  get(cid: string): Promise<Uint8Array | null>;
  unpin(cid: string): Promise<void>;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** CIDv1, raw codec (0x55), sha2-256 multihash, multibase base32 ("b" prefix). */
export function cidV1Raw(bytes: Uint8Array): string {
  const digest = createHash("sha256").update(bytes).digest();
  return `b${base32(new Uint8Array([0x01, 0x55, 0x12, 0x20, ...digest]))}`;
}

/** Shape check for CIDs served or accepted by this backend (CIDv1 base32). */
export const isCid = (s: string) => /^b[a-z2-7]{20,100}$/.test(s);

export class MemoryCidStore implements CidStore {
  readonly kind = "memory";
  readonly objects = new Map<string, Uint8Array>();
  readonly unpinned = new Set<string>();

  async put(bytes: Uint8Array): Promise<string> {
    const cid = cidV1Raw(bytes);
    this.objects.set(cid, new Uint8Array(bytes));
    this.unpinned.delete(cid);
    return cid;
  }

  async get(cid: string): Promise<Uint8Array | null> {
    return this.objects.get(cid) ?? null;
  }

  async unpin(cid: string): Promise<void> {
    this.objects.delete(cid);
    this.unpinned.add(cid);
  }
}

// ------------------------------------------------------------------------------------------ Pinata

type Fetch = typeof fetch;

export interface PinataOptions {
  /** Pinata API JWT (backend .env only; never logged, never sent anywhere but Pinata's API) */
  jwt: string;
  /** dedicated gateway origin, e.g. https://example.mypinata.cloud (serves the account's pins) */
  gateway: string;
  fetch?: Fetch;
  /** largest object accepted when reading back (bytes) */
  maxBytes?: number;
  timeoutMs?: number;
  /** read-back attempts when the returned CID is not a raw block of the bytes */
  readBackAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Pinata v3 Files API adapter (public network). Only ciphertext "SLC1" objects reach it: the upload carries
 * the bytes as application/octet-stream under a fixed neutral name ("slotin-object.bin") and no keyvalues,
 * group or other metadata, so neither the file name nor Pinata's metadata says anything about the worker.
 *
 * The CID is the one Pinata returns (CIDv1; objects larger than one block are chunked into UnixFS and get a
 * "bafybei..." CID instead of the raw "bafkrei..."). A returned CID equal to the raw-block CID of the bytes
 * is self-verifying; any other CID is read back through the gateway and compared byte for byte, and the
 * upload is deleted again when it does not match. Objects stay readable without SlotIn or the JWT through
 * any IPFS gateway (the content is addressed by its CID).
 */
export class PinataCidStore implements CidStore {
  readonly kind = "pinata";
  private readonly f: Fetch;
  private readonly gateway: string;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: PinataOptions) {
    this.f = opts.fetch ?? fetch;
    this.gateway = opts.gateway.replace(/\/+$/, "");
    this.maxBytes = opts.maxBytes ?? 12 * 1024 * 1024;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.attempts = opts.readBackAttempts ?? 5;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private auth() {
    return { Authorization: `Bearer ${this.opts.jwt}` };
  }

  async put(bytes: Uint8Array): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }), "slotin-object.bin");
    form.append("network", "public");
    form.append("name", "slotin-object.bin");
    const res = await this.f("https://uploads.pinata.cloud/v3/files", { method: "POST", headers: this.auth(), body: form, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`Pinata upload failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { id?: string; cid?: string } };
    const cid = body.data?.cid;
    const id = body.data?.id;
    if (typeof cid !== "string" || !isCid(cid) || typeof id !== "string") throw new Error("Pinata upload: unexpected response");
    if (cid === cidV1Raw(bytes)) return cid;
    for (let i = 0; i < this.attempts; i++) {
      const back = await this.get(cid).catch(() => null);
      if (back !== null) {
        if (Buffer.from(back).equals(Buffer.from(bytes))) return cid;
        break; // different content: never use this CID
      }
      await this.sleep(1000 * (i + 1));
    }
    await this.deleteById(id).catch(() => {});
    throw new Error(`Pinata upload: content at ${cid} could not be verified`);
  }

  async get(cid: string): Promise<Uint8Array | null> {
    if (!isCid(cid)) return null;
    const res = await this.f(`${this.gateway}/ipfs/${cid}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`IPFS gateway: HTTP ${res.status}`);
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > this.maxBytes) throw new Error("IPFS object too large");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > this.maxBytes) throw new Error("IPFS object too large");
    return buf;
  }

  private async deleteById(id: string) {
    const res = await this.f(`https://api.pinata.cloud/v3/files/public/${encodeURIComponent(id)}`, { method: "DELETE", headers: this.auth(), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok && res.status !== 404) throw new Error(`Pinata delete failed: HTTP ${res.status}`);
  }

  /** Deletes every Pinata file of this account with the CID (the same bytes may have been uploaded twice). */
  async unpin(cid: string): Promise<void> {
    if (!isCid(cid)) return;
    const res = await this.f(`https://api.pinata.cloud/v3/files/public?cid=${encodeURIComponent(cid)}&limit=100`, { headers: this.auth(), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`Pinata list failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { files?: { id: string; cid: string }[] } };
    for (const file of body.data?.files ?? []) if (file.cid === cid) await this.deleteById(file.id);
  }
}
