/**
 * Verification of a worker's own CareerSBT credential without SlotIn (My Career Wallet, DECISIONS.md §15.8):
 * only the chain (official CareerSBT fixed in the page's trust settings) and IPFS gateways are used; no
 * SlotIn backend, database or Pinata key. The caller injects the chain reads (e.g. ethers + MetaMask's
 * provider), the gateway fetch, the HPKE suite, the worker's key pair and keccak256.
 *
 * A credential is VALID only when every check passes AND the on-chain status is ACTIVE. A REVOKED
 * credential is never valid, even when its files still decrypt and match (they are shown as history only).
 */
import { decryptFile, type HpkeSuite, type KeyPair, sha256Hex } from "./container.js";
import { aggregateMonths, computeCredentialHash, type CredentialDocument, decodeMonths, type Months, parseCredentialJson } from "./credential.js";

export interface CareerTrust {
  chainId: number;
  /** official CareerSBT address */
  address: string;
  /** keccak256 of its runtime code (deployment record) */
  runtimeCodeHash: string;
}

export interface CareerReader {
  chainId(): Promise<bigint>;
  /** keccak256 of the code at the trusted address */
  codeHash(): Promise<string>;
  tokenOf(owner: string): Promise<bigint>;
  ownerOf(tokenId: bigint): Promise<string>;
  credentialOf(tokenId: bigint): Promise<{ jsonHash: string; months: bigint; version: number; status: number; jsonCid: string }>;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface WalletResult {
  /** VALID: all checks passed and ACTIVE; REVOKED: revoked on-chain (never valid); NONE: no credential;
   *  INVALID: a check failed */
  verdict: "VALID" | "REVOKED" | "NONE" | "INVALID";
  checks: Check[];
  tokenId: string | null;
  version: number | null;
  months: Months | null;
  document: CredentialDocument | null;
  /** decrypted evidence PDF (only when it matched the JSON's SHA-256) */
  pdf: Uint8Array | null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Fetches an object from the first gateway that returns it (gateway URL prefixes ending in /ipfs/). */
export async function fetchFromGateways(gateways: readonly string[], cid: string, fetchImpl: typeof fetch = fetch): Promise<{ bytes: Uint8Array; gateway: string } | null> {
  for (const g of gateways) {
    try {
      const res = await fetchImpl(`${g}${cid}`);
      if (res.ok) return { bytes: new Uint8Array(await res.arrayBuffer()), gateway: g };
    } catch {
      // next gateway
    }
  }
  return null;
}

export async function verifyOwnCredential(p: {
  owner: string;
  trust: CareerTrust;
  reader: CareerReader;
  fetchObject: (cid: string) => Promise<{ bytes: Uint8Array; gateway: string } | null>;
  suite: HpkeSuite;
  keys: KeyPair;
  keccak256: (data: Uint8Array) => string;
}): Promise<WalletResult> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = "") => {
    checks.push({ name, ok, detail });
    return ok;
  };
  const result = (verdict: WalletResult["verdict"], extra: Partial<WalletResult> = {}): WalletResult => ({ verdict, checks, tokenId: null, version: null, months: null, document: null, pdf: null, ...extra });

  if (!add("체인 ID", Number(await p.reader.chainId()) === p.trust.chainId, `${p.trust.chainId}`)) return result("INVALID");
  if (!add("공식 CareerSBT 코드", same(await p.reader.codeHash(), p.trust.runtimeCodeHash), p.trust.address)) return result("INVALID");
  const tokenId = await p.reader.tokenOf(p.owner);
  if (tokenId === 0n) {
    add("경력증명 보유", false, "이 지갑에 발급된 CareerSBT가 없습니다");
    return result("NONE");
  }
  const base = { tokenId: tokenId.toString() };
  if (!add("소유자", same(await p.reader.ownerOf(tokenId), p.owner), p.owner)) return result("INVALID", base);
  const c = await p.reader.credentialOf(tokenId);
  const months = decodeMonths(c.months);
  const revoked = c.status !== 1;
  add("유효 상태", !revoked, revoked ? "철회됨 — 유효한 경력증명이 아닙니다" : "ACTIVE");
  const withState = { ...base, version: c.version, months };

  const json = await p.fetchObject(c.jsonCid);
  if (!add("IPFS에서 경력 JSON 조회", json !== null, json ? `${json.gateway}${c.jsonCid}` : c.jsonCid)) return result(revoked ? "REVOKED" : "INVALID", withState);
  let doc: CredentialDocument;
  try {
    doc = parseCredentialJson(new TextDecoder().decode(await decryptFile(p.suite, p.keys, json!.bytes)));
    add("경력 JSON 복호화·형식", true);
  } catch (e) {
    add("경력 JSON 복호화·형식", false, (e as Error).message);
    return result(revoked ? "REVOKED" : "INVALID", withState);
  }
  let ok = add("jsonHash = 온체인 값", same(computeCredentialHash(doc, p.keccak256), c.jsonHash));
  ok = add("JSON의 체인·컨트랙트·소유자", doc.chainId === String(p.trust.chainId) && same(doc.contract, p.trust.address) && same(doc.owner, p.owner)) && ok;
  // an ACTIVE credential holds exactly the JSON's version; a revoke moved the version past it
  ok = add("버전", revoked ? Number(doc.version) < c.version : Number(doc.version) === c.version, `JSON ${doc.version}, 온체인 ${c.version}`) && ok;
  const recount = aggregateMonths(Object.values(doc.careers));
  ok = add("재집계 개월 수 = 온체인 개월 수", recount.every((m, i) => m === months[i]), recount.join("/")) && ok;
  let pdf: Uint8Array | null = null;
  const pdfObj = await p.fetchObject(doc.evidence.cid);
  if (add("IPFS에서 증빙 PDF 조회", pdfObj !== null, doc.evidence.cid)) {
    try {
      const bytes = await decryptFile(p.suite, p.keys, pdfObj!.bytes);
      if (add("증빙 PDF SHA-256 = JSON 값", (await sha256Hex(bytes)) === doc.evidence.sha256.toLowerCase())) pdf = bytes;
      else ok = false;
    } catch (e) {
      ok = add("증빙 PDF 복호화", false, (e as Error).message) && false;
    }
  } else ok = false;
  const extra = { ...withState, document: doc, pdf };
  if (revoked) return result("REVOKED", extra);
  return result(ok ? "VALID" : "INVALID", extra);
}
