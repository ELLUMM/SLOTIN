/**
 * Encrypted career file objects stored on public IPFS (DECISIONS.md §15.5) and the worker's file
 * encryption key. Web Crypto only (Node 22 and Chrome); the HPKE suite is passed in by the caller
 * (`@hpke/core`: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) so this folder keeps no dependencies.
 *
 * Object layout (JSON and PDF alike, fixed offsets, no plaintext metadata):
 *   "SLC1" (4) | HPKE enc (65, uncompressed P-256) | file key sealed to the worker (48 = 32 + tag) | IV (12) | AES-256-GCM ciphertext
 *   - every file has its own random 32-byte AES key ("file key")
 *   - the file key is sealed to the worker's public key with HPKE (info "slotin-career-file-v1", aad = magic)
 *   - the file is encrypted with AES-256-GCM, aad = the 117-byte header, so the header cannot be swapped
 * The worker opens the sealed file key with their private key; an external verifier receives the file
 * key sealed to its own one-time key instead (share grant, info "slotin-career-share-v1") and ignores the
 * worker's header.
 */

/** Web Crypto key types, taken from the runtime so the module also type-checks without the DOM library. */
type Subtle = typeof globalThis.crypto.subtle;
export type Key = Awaited<ReturnType<Subtle["importKey"]>>;
export interface KeyPair {
  privateKey: Key;
  publicKey: Key;
}

const MAGIC = new TextEncoder().encode("SLC1");
const ENC_LENGTH = 65;
const SEALED_KEY_LENGTH = 48;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
export const HEADER_LENGTH = MAGIC.length + ENC_LENGTH + SEALED_KEY_LENGTH;
export const FILE_INFO = new TextEncoder().encode("slotin-career-file-v1");
export const SHARE_INFO = new TextEncoder().encode("slotin-career-share-v1");

/** The part of an `@hpke/core` CipherSuite this module uses. */
export interface HpkeSuite {
  seal(
    params: { recipientPublicKey: Key; info?: Uint8Array },
    pt: Uint8Array,
    aad?: Uint8Array,
  ): Promise<{ ct: ArrayBuffer; enc: ArrayBuffer }>;
  open(params: { recipientKey: Key | KeyPair; enc: Uint8Array; info?: Uint8Array }, ct: Uint8Array, aad?: Uint8Array): Promise<ArrayBuffer>;
}

export class ContainerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContainerError";
  }
}

const subtle = () => globalThis.crypto.subtle;
/** Typed-array views here never wrap a SharedArrayBuffer; this narrows the type for Web Crypto (DOM lib). */
const bs = (u: Uint8Array) => u as Uint8Array<ArrayBuffer>;
const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const P256 = { name: "ECDH", namedCurve: "P-256" } as const;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---- encoding helpers ----

export function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new ContainerError("invalid base64url text");
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export const toHex = (bytes: Uint8Array) => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;

export function fromHex(text: string): Uint8Array {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(text)) throw new ContainerError("invalid 0x-hex text");
  return Uint8Array.from(text.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
}

/** SHA-256 as lowercase 0x-hex. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await subtle().digest("SHA-256", bs(data))));
}

/**
 * Proof that the worker decrypted the PDF of one issuance: SHA-256(plaintext PDF || proof nonce).
 * The nonce is random per issuance, so the value cannot be derived from the published SHA-256.
 */
export const pdfDecryptionProof = (pdf: Uint8Array, proofNonceHex: string) => sha256Hex(concat(pdf, fromHex(proofNonceHex)));

// ---- keys ----

/** A new P-256 key pair (private key extractable once, to write the backup). */
export async function generateWorkerKeyPair(): Promise<KeyPair> {
  return subtle().generateKey(P256, true, ["deriveBits"]);
}

/** Uncompressed public key (65 bytes). */
export async function exportPublicKey(publicKey: Key): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey("raw", publicKey));
}

export async function importPublicKey(raw: Uint8Array): Promise<Key> {
  if (raw.length !== ENC_LENGTH || raw[0] !== 4) throw new ContainerError("public key must be 65 bytes (uncompressed P-256)");
  return subtle().importKey("raw", bs(raw), P256, true, []);
}

/** Re-imports the key pair with a non-extractable private key (what the browser keeps in IndexedDB). */
export async function lockKeyPair(pair: KeyPair): Promise<KeyPair> {
  const pkcs8 = await subtle().exportKey("pkcs8", pair.privateKey);
  const privateKey = await subtle().importKey("pkcs8", pkcs8, P256, false, ["deriveBits"]);
  return { privateKey, publicKey: pair.publicKey };
}

export const BACKUP_FORMAT = "slotin-career-key-backup";
export const BACKUP_ITERATIONS = 600_000;
const MIN_PASSWORD_LENGTH = 10;

async function backupKey(password: string, salt: Uint8Array, iterations: number): Promise<Key> {
  const base = await subtle().importKey("raw", new TextEncoder().encode(password.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: bs(salt), iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/**
 * Password-protected backup of the worker's key pair (JSON text the worker downloads; never sent to the
 * backend). PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM over the PKCS#8 private key, with the
 * public key as additional data.
 */
export async function createKeyBackup(pair: KeyPair, password: string): Promise<string> {
  if ([...password].length < MIN_PASSWORD_LENGTH) throw new ContainerError(`backup password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  const salt = random(16);
  const iv = random(IV_LENGTH);
  const publicKey = await exportPublicKey(pair.publicKey);
  const pkcs8 = new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey));
  const key = await backupKey(password, salt, BACKUP_ITERATIONS);
  const ciphertext = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: bs(publicKey) }, key, pkcs8));
  return JSON.stringify({
    format: BACKUP_FORMAT,
    version: "1",
    kdf: "PBKDF2-SHA256",
    iterations: String(BACKUP_ITERATIONS),
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    publicKey: toBase64Url(publicKey),
    ciphertext: toBase64Url(ciphertext),
  });
}

/** Restores a backup: non-extractable private key + public key. Wrong password -> ContainerError. */
export async function restoreKeyBackup(json: string, password: string): Promise<KeyPair> {
  let b: Record<string, string>;
  try {
    b = JSON.parse(json) as Record<string, string>;
  } catch {
    throw new ContainerError("backup file is not valid JSON");
  }
  if (b.format !== BACKUP_FORMAT || b.version !== "1" || b.kdf !== "PBKDF2-SHA256") throw new ContainerError("not a SlotIn key backup (v1)");
  const iterations = Number(b.iterations);
  if (!Number.isSafeInteger(iterations) || iterations < BACKUP_ITERATIONS) throw new ContainerError("unsupported backup parameters");
  const publicKeyRaw = fromBase64Url(b.publicKey);
  const key = await backupKey(password, fromBase64Url(b.salt), iterations);
  let pkcs8: ArrayBuffer;
  try {
    pkcs8 = await subtle().decrypt({ name: "AES-GCM", iv: bs(fromBase64Url(b.iv)), additionalData: bs(publicKeyRaw) }, key, bs(fromBase64Url(b.ciphertext)));
  } catch {
    throw new ContainerError("wrong password or damaged backup");
  }
  const privateKey = await subtle().importKey("pkcs8", pkcs8, P256, false, ["deriveBits"]);
  return { privateKey, publicKey: await importPublicKey(publicKeyRaw) };
}

// ---- HPKE sealing of small secrets (file keys) ----

export interface Sealed {
  enc: Uint8Array;
  ciphertext: Uint8Array;
}

export async function sealBytes(suite: HpkeSuite, recipientPublicKey: Key, data: Uint8Array, info: Uint8Array, aad = MAGIC): Promise<Sealed> {
  const r = await suite.seal({ recipientPublicKey, info }, data, aad);
  return { enc: new Uint8Array(r.enc), ciphertext: new Uint8Array(r.ct) };
}

export async function openBytes(suite: HpkeSuite, recipientKey: KeyPair, sealed: Sealed, info: Uint8Array, aad = MAGIC): Promise<Uint8Array> {
  try {
    return new Uint8Array(await suite.open({ recipientKey, enc: sealed.enc, info }, sealed.ciphertext, aad));
  } catch {
    throw new ContainerError("cannot open the sealed key with this private key");
  }
}

// ---- file objects ----

export interface ParsedObject {
  header: Uint8Array;
  sealedFileKey: Sealed;
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

export function parseObject(object: Uint8Array): ParsedObject {
  if (object.length < HEADER_LENGTH + IV_LENGTH + TAG_LENGTH) throw new ContainerError("object is too short");
  if (!MAGIC.every((b, i) => object[i] === b)) throw new ContainerError("not a SlotIn career file object (magic)");
  const enc = object.subarray(MAGIC.length, MAGIC.length + ENC_LENGTH);
  const sealed = object.subarray(MAGIC.length + ENC_LENGTH, HEADER_LENGTH);
  return {
    header: object.subarray(0, HEADER_LENGTH),
    sealedFileKey: { enc, ciphertext: sealed },
    iv: object.subarray(HEADER_LENGTH, HEADER_LENGTH + IV_LENGTH),
    ciphertext: object.subarray(HEADER_LENGTH + IV_LENGTH),
  };
}

/** Encrypts a file for the worker: a new random file key, sealed to `workerPublicKey` inside the object. */
export async function encryptFile(suite: HpkeSuite, workerPublicKey: Key, plaintext: Uint8Array): Promise<Uint8Array> {
  const fileKey = random(32);
  const sealed = await sealBytes(suite, workerPublicKey, fileKey, FILE_INFO);
  if (sealed.enc.length !== ENC_LENGTH || sealed.ciphertext.length !== SEALED_KEY_LENGTH) throw new ContainerError("unexpected HPKE output size");
  const header = concat(MAGIC, sealed.enc, sealed.ciphertext);
  const iv = random(IV_LENGTH);
  const key = await subtle().importKey("raw", fileKey, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: bs(header) }, key, bs(plaintext)));
  return concat(header, iv, ciphertext);
}

/** The worker opens the file key sealed in the object's header. */
export async function openFileKey(suite: HpkeSuite, worker: KeyPair, object: Uint8Array): Promise<Uint8Array> {
  const key = await openBytes(suite, worker, parseObject(object).sealedFileKey, FILE_INFO);
  if (key.length !== 32) throw new ContainerError("unexpected file key size");
  return key;
}

/** Decrypts an object with its file key (worker's own or received in a share grant). */
export async function decryptWithFileKey(object: Uint8Array, fileKey: Uint8Array): Promise<Uint8Array> {
  const p = parseObject(object);
  const key = await subtle().importKey("raw", bs(fileKey), "AES-GCM", false, ["decrypt"]);
  try {
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: bs(p.iv), additionalData: bs(p.header) }, key, bs(p.ciphertext)));
  } catch {
    throw new ContainerError("decryption failed (wrong key or modified object)");
  }
}

/** Worker-side convenience: open the sealed file key and decrypt. */
export async function decryptFile(suite: HpkeSuite, worker: KeyPair, object: Uint8Array): Promise<Uint8Array> {
  return decryptWithFileKey(object, await openFileKey(suite, worker, object));
}
