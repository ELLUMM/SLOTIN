/**
 * External career presentation without a relay server (DECISIONS.md §15.8): request link <-> response code.
 *
 * 1. The verifier's page (verify.html) creates a temporary P-256 key pair, a 32-byte nonce and an expiry
 *    (default 30 minutes) and gives the worker a REQUEST LINK carrying them (public key only).
 * 2. The worker's browser opens both file keys of the current credential (JSON and evidence PDF) with the
 *    worker's key, seals them to the verifier's public key (HPKE, SHARE_INFO), and signs an EIP-712
 *    Presentation bound to that request (owner, tokenId, version, jsonHash, both CID hashes, recipient key
 *    hash, nonce, expiry). The RESPONSE CODE carries the sealed keys, the CIDs and the signature.
 * 3. The verifier's page checks everything against the official CareerSBT and IPFS (no SlotIn backend).
 *
 * Expiry limits the VALIDITY OF THE PRESENTATION: after expiresAt the page no longer accepts the code as a
 * valid proof. It does not and cannot take back what was already obtained: a verifier who opened the code
 * before keeps the file keys and any decrypted data, and the ciphertext stays on public IPFS.
 */
import { decryptWithFileKey, fromBase64Url, type HpkeSuite, importPublicKey, type KeyPair, openBytes, openFileKey, type Sealed, sealBytes, SHARE_INFO, sha256Hex, toBase64Url, toHex } from "./container.js";
import { aggregateMonths, computeCredentialHash, type CredentialDocument, decodeMonths, type Months, parseCredentialJson } from "./credential.js";
import { domainFor, PRESENTATION_DOMAIN, PRESENTATION_TYPES } from "./typed-data.js";
import type { CareerReader, CareerTrust, Check } from "./verify.js";

export const PRESENTATION_TTL_SECONDS = 30 * 60;
const REQUEST_FORMAT = "slotin-career-request";
const RESPONSE_FORMAT = "slotin-career-response";

export class PresentationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PresentationError";
  }
}

export interface PresentationRequest {
  format: typeof REQUEST_FORMAT;
  version: "1";
  chainId: number;
  contract: string;
  /** verifier's temporary P-256 public key (65 bytes, base64url) */
  recipientKey: string;
  /** 32 bytes, 0x-hex */
  nonce: string;
  /** Unix seconds */
  expiresAt: number;
  /** optional free label of the verifier (shown to the worker; not verified) */
  label?: string;
}

export interface PresentationResponse {
  format: typeof RESPONSE_FORMAT;
  version: "1";
  owner: string;
  tokenId: string;
  credentialVersion: number;
  jsonHash: string;
  jsonCid: string;
  pdfCid: string;
  nonce: string;
  expiresAt: number;
  recipientKeyHash: string;
  jsonKey: { enc: string; ct: string };
  pdfKey: { enc: string; ct: string };
  signature: string;
}

const enc = (v: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(v)));
function dec<T>(code: string, format: string): T {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(fromBase64Url(code.trim())));
  } catch {
    throw new PresentationError("코드 형식이 올바르지 않습니다");
  }
  if (v === null || typeof v !== "object" || (v as { format?: unknown }).format !== format || (v as { version?: unknown }).version !== "1") {
    throw new PresentationError("SlotIn 경력증명 요청·응답 코드가 아닙니다");
  }
  return v as T;
}

export const encodeRequest = (r: PresentationRequest) => enc(r);
export const encodeResponse = (r: PresentationResponse) => enc(r);
export function decodeRequest(code: string): PresentationRequest {
  const r = dec<PresentationRequest>(code, REQUEST_FORMAT);
  if (!/^0x[0-9a-f]{64}$/.test(r.nonce) || !Number.isSafeInteger(r.expiresAt) || typeof r.recipientKey !== "string" || !Number.isSafeInteger(r.chainId) || !/^0x[0-9a-fA-F]{40}$/.test(r.contract)) {
    throw new PresentationError("요청 내용이 올바르지 않습니다");
  }
  if (r.label !== undefined && (typeof r.label !== "string" || r.label.length > 100)) throw new PresentationError("요청 이름이 올바르지 않습니다");
  return r;
}
export const decodeResponse = (code: string) => dec<PresentationResponse>(code, RESPONSE_FORMAT);

/** keccak256 of the raw recipient public key bytes. */
export const recipientKeyHash = (recipientKey: string, keccak256: (d: Uint8Array) => string) => keccak256(fromBase64Url(recipientKey)).toLowerCase();

/** Verifier: a new request (the private key stays with the verifier's page). */
export function createRequest(p: { trust: CareerTrust; recipientPublicKey: Uint8Array; nowSeconds: number; ttlSeconds?: number; label?: string; random?: (n: number) => Uint8Array }): PresentationRequest {
  const rnd = p.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
  return {
    format: REQUEST_FORMAT,
    version: "1",
    chainId: p.trust.chainId,
    contract: p.trust.address,
    recipientKey: toBase64Url(p.recipientPublicKey),
    nonce: toHex(rnd(32)),
    expiresAt: p.nowSeconds + (p.ttlSeconds ?? PRESENTATION_TTL_SECONDS),
    ...(p.label ? { label: p.label } : {}),
  };
}

/** Presentation typed-data value of a response. */
export function presentationValue(r: Pick<PresentationResponse, "owner" | "tokenId" | "credentialVersion" | "jsonHash" | "jsonCid" | "pdfCid" | "recipientKeyHash" | "nonce" | "expiresAt">, keccak256: (d: Uint8Array) => string) {
  const te = new TextEncoder();
  return {
    owner: r.owner,
    tokenId: BigInt(r.tokenId),
    version: BigInt(r.credentialVersion),
    jsonHash: r.jsonHash,
    jsonCidHash: keccak256(te.encode(r.jsonCid)),
    pdfCidHash: keccak256(te.encode(r.pdfCid)),
    recipientKeyHash: r.recipientKeyHash,
    nonce: r.nonce,
    expiresAt: BigInt(r.expiresAt),
  };
}
export const presentationDomain = (trust: CareerTrust) => domainFor(PRESENTATION_DOMAIN, trust.chainId, trust.address);
export { PRESENTATION_TYPES };

/**
 * Worker: builds the response for a request from the worker's own VALID credential. `sign` signs the
 * Presentation typed data with the owner's wallet (MetaMask eth_signTypedData_v4).
 */
export async function createResponse(p: {
  request: PresentationRequest;
  trust: CareerTrust;
  owner: string;
  tokenId: bigint;
  credentialVersion: number;
  jsonHash: string;
  jsonCid: string;
  document: CredentialDocument;
  jsonObject: Uint8Array;
  pdfObject: Uint8Array;
  keys: KeyPair;
  suite: HpkeSuite;
  keccak256: (d: Uint8Array) => string;
  nowSeconds: number;
  sign: (domain: ReturnType<typeof presentationDomain>, types: typeof PRESENTATION_TYPES, value: ReturnType<typeof presentationValue>) => Promise<string>;
}): Promise<PresentationResponse> {
  const r = p.request;
  if (r.chainId !== p.trust.chainId || r.contract.toLowerCase() !== p.trust.address.toLowerCase()) throw new PresentationError("다른 체인·컨트랙트에 대한 요청입니다");
  if (p.nowSeconds >= r.expiresAt) throw new PresentationError("요청 링크의 유효 시간이 지났습니다. 검증자에게 새 링크를 요청하세요");
  const recipient = await importPublicKey(fromBase64Url(r.recipientKey));
  const seal = async (object: Uint8Array): Promise<{ enc: string; ct: string }> => {
    const s: Sealed = await sealBytes(p.suite, recipient, await openFileKey(p.suite, p.keys, object), SHARE_INFO);
    return { enc: toBase64Url(s.enc), ct: toBase64Url(s.ciphertext) };
  };
  const base = {
    owner: p.owner,
    tokenId: p.tokenId.toString(),
    credentialVersion: p.credentialVersion,
    jsonHash: p.jsonHash.toLowerCase(),
    jsonCid: p.jsonCid,
    pdfCid: p.document.evidence.cid,
    nonce: r.nonce,
    expiresAt: r.expiresAt,
    recipientKeyHash: recipientKeyHash(r.recipientKey, p.keccak256),
  };
  const signature = await p.sign(presentationDomain(p.trust), PRESENTATION_TYPES, presentationValue(base, p.keccak256));
  return { format: RESPONSE_FORMAT, version: "1", ...base, jsonKey: await seal(p.jsonObject), pdfKey: await seal(p.pdfObject), signature };
}

export interface PresentationResult {
  /** VALID: every check passed. EXPIRED: the presentation's validity ended (no longer accepted as proof).
   *  REVOKED: the credential is revoked on-chain. OUTDATED: a newer version exists. INVALID: a check failed. */
  verdict: "VALID" | "EXPIRED" | "REVOKED" | "OUTDATED" | "INVALID";
  checks: Check[];
  owner: string | null;
  months: Months | null;
  document: CredentialDocument | null;
  pdf: Uint8Array | null;
}

/** Verifier: checks a response against the request it created, the official contract and IPFS. */
export async function verifyResponse(p: {
  code: string;
  request: PresentationRequest;
  recipient: KeyPair;
  trust: CareerTrust;
  reader: CareerReader;
  fetchObject: (cid: string) => Promise<{ bytes: Uint8Array; gateway: string } | null>;
  suite: HpkeSuite;
  keccak256: (d: Uint8Array) => string;
  recoverTypedData: (domain: ReturnType<typeof presentationDomain>, types: typeof PRESENTATION_TYPES, value: ReturnType<typeof presentationValue>, signature: string) => string;
  nowSeconds: number;
}): Promise<PresentationResult> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = "") => {
    checks.push({ name, ok, detail });
    return ok;
  };
  const out = (verdict: PresentationResult["verdict"], extra: Partial<PresentationResult> = {}): PresentationResult => ({ verdict, checks, owner: null, months: null, document: null, pdf: null, ...extra });
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  let r: PresentationResponse;
  try {
    r = decodeResponse(p.code);
  } catch (e) {
    add("응답 코드 형식", false, (e as Error).message);
    return out("INVALID");
  }
  // bound to this verifier's own request
  if (!add("nonce = 내가 만든 요청", same(r.nonce, p.request.nonce))) return out("INVALID");
  if (!add("만료 시각 = 내가 만든 요청", r.expiresAt === p.request.expiresAt)) return out("INVALID");
  if (!add("수신자 공개키 = 내 키", same(r.recipientKeyHash, recipientKeyHash(p.request.recipientKey, p.keccak256)))) return out("INVALID");
  let signer = "";
  try {
    signer = p.recoverTypedData(presentationDomain(p.trust), PRESENTATION_TYPES, presentationValue(r, p.keccak256), r.signature);
  } catch {
    // malformed
  }
  if (!add("지갑 서명 = 소유자", signer !== "" && same(signer, r.owner), r.owner)) return out("INVALID");
  // the official contract
  if (!add("체인 ID", Number(await p.reader.chainId()) === p.trust.chainId)) return out("INVALID");
  if (!add("공식 CareerSBT 코드", same(await p.reader.codeHash(), p.trust.runtimeCodeHash), p.trust.address)) return out("INVALID");
  const tokenId = BigInt(r.tokenId);
  if (!add("서명자 = 온체인 소유자(ownerOf)", same(await p.reader.ownerOf(tokenId), r.owner))) return out("INVALID");
  const c = await p.reader.credentialOf(tokenId);
  const months = decodeMonths(c.months);
  const revoked = c.status !== 1;
  const outdated = c.version !== r.credentialVersion;
  add("유효 상태 (ACTIVE)", !revoked, revoked ? "철회된 경력증명" : "ACTIVE");
  add("최신 버전", !outdated, `제시 v${r.credentialVersion}, 온체인 v${c.version}`);
  const expired = p.nowSeconds >= r.expiresAt;
  add("제시 유효 시간", !expired, new Date(r.expiresAt * 1000).toISOString());
  let ok = true;
  if (!outdated) {
    ok = add("공유 JSON CID = 온체인 CID", r.jsonCid === c.jsonCid) && ok;
    ok = add("jsonHash = 온체인 값", same(r.jsonHash, c.jsonHash)) && ok;
  }
  // files
  let doc: CredentialDocument | null = null;
  let pdf: Uint8Array | null = null;
  try {
    const jsonObj = await p.fetchObject(r.jsonCid);
    if (!add("IPFS에서 경력 JSON 조회", jsonObj !== null, r.jsonCid)) return out("INVALID", { owner: r.owner, months });
    const jsonKey = await openBytes(p.suite, p.recipient, { enc: fromBase64Url(r.jsonKey.enc), ciphertext: fromBase64Url(r.jsonKey.ct) }, SHARE_INFO);
    doc = parseCredentialJson(new TextDecoder().decode(await decryptWithFileKey(jsonObj!.bytes, jsonKey)));
    add("경력 JSON 복호화·형식", true);
    ok = add("JSON 해시 = 제시·온체인 값", same(computeCredentialHash(doc, p.keccak256), r.jsonHash)) && ok;
    ok = add("JSON의 체인·컨트랙트·소유자", doc.chainId === String(p.trust.chainId) && same(doc.contract, p.trust.address) && same(doc.owner, r.owner)) && ok;
    ok = add("JSON 버전 = 제시 버전", Number(doc.version) === r.credentialVersion) && ok;
    const recount = aggregateMonths(Object.values(doc.careers));
    if (!outdated && !revoked) ok = add("재집계 개월 수 = 온체인 개월 수", recount.every((m, i) => m === months[i]), recount.join("/")) && ok;
    ok = add("공유 PDF CID = JSON의 증빙 CID", r.pdfCid === doc.evidence.cid) && ok;
    const pdfObj = await p.fetchObject(r.pdfCid);
    if (add("IPFS에서 증빙 PDF 조회", pdfObj !== null, r.pdfCid)) {
      const pdfKey = await openBytes(p.suite, p.recipient, { enc: fromBase64Url(r.pdfKey.enc), ciphertext: fromBase64Url(r.pdfKey.ct) }, SHARE_INFO);
      const bytes = await decryptWithFileKey(pdfObj!.bytes, pdfKey);
      if (add("증빙 PDF SHA-256 = JSON 값", (await sha256Hex(bytes)) === doc.evidence.sha256.toLowerCase())) pdf = bytes;
      else ok = false;
    } else ok = false;
  } catch (e) {
    add("파일 키 열기·복호화", false, (e as Error).message);
    ok = false;
  }
  const extra = { owner: r.owner, months, document: doc, pdf };
  if (!ok) return out("INVALID", extra);
  if (revoked) return out("REVOKED", extra);
  if (outdated) return out("OUTDATED", extra);
  if (expired) return out("EXPIRED", extra);
  return out("VALID", extra);
}
