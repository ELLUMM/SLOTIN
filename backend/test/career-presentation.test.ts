/**
 * External presentation (request link <-> response code, DECISIONS.md §15.8) with real encryption and EIP-712
 * signatures against an in-memory CareerSBT reader and IPFS store (no backend involved). Real chain:
 * test/chain/career-issuance.test.ts.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { getAddress, hexlify, keccak256, verifyTypedData, Wallet } from "ethers";
import { encryptFile, exportPublicKey, generateWorkerKeyPair, lockKeyPair, sha256Hex, type KeyPair } from "../../shared/career/container.ts";
import { buildCredential, canonicalCredentialJson, computeCredentialHash, encodeMonths, summaryMonths } from "../../shared/career/credential.ts";
import { createRequest, createResponse, decodeRequest, decodeResponse, encodeRequest, encodeResponse, PRESENTATION_TTL_SECONDS, type PresentationRequest, verifyResponse } from "../../shared/career/presentation.ts";
import type { CareerReader, CareerTrust } from "../../shared/career/verify.ts";
import { cidV1Raw, MemoryCidStore } from "../src/storage/ipfs.ts";
import { hpke } from "./career-helpers.ts";

const TRUST: CareerTrust = { chainId: 31337, address: getAddress(hexlify(randomBytes(20))), runtimeCodeHash: keccak256("0x6080") };
const PDF = new TextEncoder().encode("%PDF-1.4 fictitious evidence");

async function setup() {
  const worker = Wallet.createRandom();
  const keys = await lockKeyPair(await generateWorkerKeyPair());
  const ipfs = new MemoryCidStore();
  const pdfObject = await encryptFile(hpke, keys.publicKey, PDF);
  const pdfCid = await ipfs.put(pdfObject);
  const doc = buildCredential(
    {
      chainId: 31337,
      contract: TRUST.address,
      owner: worker.address,
      version: 1,
      subjectName: "홍길동",
      careers: [{ workplaceName: "가상 편의점", businessNumber: "111-11-11119", workCategoryCode: 3, verifiedMonths: ["2025-08", "2025-09"] }],
      evidence: { cid: pdfCid, sha256: await sha256Hex(PDF) },
      reviewedAt: new Date().toISOString(),
      salt: hexlify(randomBytes(32)),
    },
    "2026-11",
  );
  const jsonObject = await encryptFile(hpke, keys.publicKey, new TextEncoder().encode(canonicalCredentialJson(doc)));
  const jsonCid = await ipfs.put(jsonObject);
  const jsonHash = computeCredentialHash(doc, keccak256);
  const chain = { owner: worker.address, version: 1, status: 1, jsonHash, jsonCid, months: encodeMonths(summaryMonths(doc)), code: TRUST.runtimeCodeHash };
  const reader: CareerReader = {
    chainId: async () => 31337n,
    codeHash: async () => chain.code,
    tokenOf: async (o) => (o.toLowerCase() === worker.address.toLowerCase() ? 1n : 0n),
    ownerOf: async () => chain.owner,
    credentialOf: async () => ({ jsonHash: chain.jsonHash, months: chain.months, version: chain.version, status: chain.status, jsonCid: chain.jsonCid }),
  };
  return { worker, keys, ipfs, doc, jsonObject, pdfObject, jsonCid, jsonHash, chain, reader };
}
type S = Awaited<ReturnType<typeof setup>>;

async function verifier(now: number) {
  const recipient = await generateWorkerKeyPair(); // temporary key of the verifier's page
  const request = createRequest({ trust: TRUST, recipientPublicKey: await exportPublicKey(recipient.publicKey), nowSeconds: now, label: "가상 편의점 채용 담당" });
  return { recipient, request, link: encodeRequest(request) };
}

async function respond(s: S, request: PresentationRequest, now: number, signer: Wallet = s.worker as unknown as Wallet) {
  const r = await createResponse({
    request,
    trust: TRUST,
    owner: s.worker.address,
    tokenId: 1n,
    credentialVersion: 1,
    jsonHash: s.jsonHash,
    jsonCid: s.jsonCid,
    document: s.doc,
    jsonObject: s.jsonObject,
    pdfObject: s.pdfObject,
    keys: s.keys,
    suite: hpke,
    keccak256,
    nowSeconds: now,
    sign: (d, t, v) => signer.signTypedData(d, t, v),
  });
  return encodeResponse(r);
}

const check = (s: S, code: string, v: { request: PresentationRequest; recipient: KeyPair }, now: number, fetchObject?: (cid: string) => Promise<{ bytes: Uint8Array; gateway: string } | null>) =>
  verifyResponse({
    code,
    request: v.request,
    recipient: v.recipient,
    trust: TRUST,
    reader: s.reader,
    fetchObject: fetchObject ?? (async (cid) => ((await s.ipfs.get(cid)) ? { bytes: (await s.ipfs.get(cid))!, gateway: "test/" } : null)),
    suite: hpke,
    keccak256,
    recoverTypedData: verifyTypedData,
    nowSeconds: now,
  });

describe("career presentation: request link <-> response code (no backend)", () => {
  const now = Math.floor(Date.now() / 1000);

  it("valid: both file keys sealed to the verifier, signature by the owner, latest ACTIVE version, files match", async () => {
    const s = await setup();
    const v = await verifier(now);
    const req = decodeRequest(v.link);
    assert.equal(req.expiresAt - now, PRESENTATION_TTL_SECONDS); // default 30 minutes
    const code = await respond(s, req, now + 60);
    const res = await check(s, code, v, now + 120);
    assert.equal(res.verdict, "VALID", JSON.stringify(res.checks.filter((c) => !c.ok)));
    assert.deepEqual(Buffer.from(res.pdf!), Buffer.from(PDF));
    assert.equal(res.document!.subjectName, "홍길동");
    // the response carries no plaintext and no worker key
    const raw = JSON.stringify(decodeResponse(code));
    assert.ok(!raw.includes("홍길동") && !raw.includes("가상 편의점"));
    assert.deepEqual(Object.keys(decodeResponse(code)).sort(), ["credentialVersion", "expiresAt", "format", "jsonCid", "jsonHash", "jsonKey", "nonce", "owner", "pdfCid", "pdfKey", "recipientKeyHash", "signature", "tokenId", "version"]);
  });

  it("expired: the presentation is no longer accepted as proof (EXPIRED), although the keys it carried still open the files", async () => {
    const s = await setup();
    const v = await verifier(now);
    const code = await respond(s, v.request, now + 10);
    const late = await check(s, code, v, v.request.expiresAt + 1);
    assert.equal(late.verdict, "EXPIRED");
    assert.equal(late.checks.find((c) => c.name === "제시 유효 시간")!.ok, false);
    assert.ok(late.pdf !== null); // what was handed over cannot be taken back (documented limit)
    // and the worker cannot answer an expired request
    await assert.rejects(respond(s, v.request, v.request.expiresAt), /유효 시간/);
  });

  it("another verifier (different key / nonce) cannot use the code; tampered fields or a foreign signature fail", async () => {
    const s = await setup();
    const v = await verifier(now);
    const code = await respond(s, v.request, now + 10);
    const other = await verifier(now);
    assert.equal((await check(s, code, other, now + 20)).verdict, "INVALID"); // other nonce
    // same nonce, other recipient key: cannot open the sealed keys and the key hash differs
    const thief = { request: { ...v.request }, recipient: other.recipient };
    const stolen = await check(s, code, thief, now + 20);
    assert.equal(stolen.verdict, "INVALID");
    const r = decodeResponse(code);
    for (const tampered of [{ ...r, credentialVersion: 2 }, { ...r, jsonCid: cidV1Raw(new Uint8Array([1])) }, { ...r, expiresAt: r.expiresAt + 3600 }, { ...r, owner: Wallet.createRandom().address }]) {
      assert.equal((await check(s, encodeResponse(tampered), v, now + 20)).verdict, "INVALID");
    }
    const forged = await respond(s, v.request, now + 10, Wallet.createRandom() as unknown as Wallet);
    const f = await check(s, forged, v, now + 20);
    assert.equal(f.verdict, "INVALID");
    assert.equal(f.checks.find((c) => c.name === "지갑 서명 = 소유자")!.ok, false);
    assert.equal((await check(s, "not-a-code", v, now)).verdict, "INVALID");
  });

  it("revoked, outdated version, other contract code and tampered IPFS objects are not valid", async () => {
    const s = await setup();
    const v = await verifier(now);
    const code = await respond(s, v.request, now + 10);
    s.chain.status = 2;
    s.chain.version = 2;
    assert.equal((await check(s, code, v, now + 20)).verdict, "REVOKED");
    s.chain.status = 1;
    s.chain.version = 3; // re-activated with newer content
    s.chain.jsonHash = keccak256("0x01");
    assert.equal((await check(s, code, v, now + 20)).verdict, "OUTDATED");
    s.chain.version = 1;
    s.chain.jsonHash = s.jsonHash;
    s.chain.code = keccak256("0x02");
    assert.equal((await check(s, code, v, now + 20)).verdict, "INVALID");
    s.chain.code = TRUST.runtimeCodeHash;
    const flipped = async (cid: string) => {
      const b = new Uint8Array((await s.ipfs.get(cid))!);
      b[b.length - 1] ^= 1;
      return { bytes: b, gateway: "evil/" };
    };
    assert.equal((await check(s, code, v, now + 20, flipped)).verdict, "INVALID");
    assert.equal((await check(s, code, v, now + 20, async () => null)).verdict, "INVALID");
    assert.equal((await check(s, code, v, now + 20)).verdict, "VALID");
  });

  it("request link validation", async () => {
    const v = await verifier(now);
    assert.throws(() => decodeRequest("x"), /형식/);
    assert.throws(() => decodeRequest(encodeRequest({ ...v.request, nonce: "0x12" })), /올바르지/);
    assert.throws(() => decodeRequest(encodeResponse({ format: "slotin-career-response", version: "1" } as never)), /아닙니다/);
    const s = await setup();
    await assert.rejects(respond(s, { ...v.request, contract: getAddress(hexlify(randomBytes(20))) }, now), /다른 체인/);
  });
});
