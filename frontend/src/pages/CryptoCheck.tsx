/**
 * M1 browser check (Chrome): the worker's file key in IndexedDB, password backup / restore, Node <-> browser
 * decryption of career file objects, and MetaMask EIP-712 signatures (Consent, Presentation). Development
 * page only; it uses no backend API. Node-side counterparts:
 *   backend:   npm run career:crypto-check -- encrypt <publicKey> | decrypt <backupFile> <object>
 *   contracts: CONSENT_JSON=<file> npx hardhat run scripts/career-consent-check.ts
 */
import { getAddress, keccak256, toUtf8Bytes, TypedDataEncoder, verifyTypedData } from "ethers";
import { useState } from "react";
import {
  createKeyBackup,
  decryptFile,
  encryptFile,
  exportPublicKey,
  fromBase64Url,
  generateWorkerKeyPair,
  type KeyPair,
  lockKeyPair,
  restoreKeyBackup,
  sha256Hex,
  toBase64Url,
} from "../../../shared/career/container.ts";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor, PRESENTATION_DOMAIN, PRESENTATION_TYPES } from "../../../shared/career/typed-data.ts";
import { loadKeyPair, saveKeyPair, suite } from "../lib/career-crypto.ts";
import { connectWallet } from "../lib/wallet.ts";

const KEY_ID = "dev-check";
// CareerSBT deployed first by account #0 on a fresh in-process Hardhat network (scripts/career-consent-check.ts)
const DEFAULT_CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const POLICY_HASH = "0xe97082a6af029b14f40533156c1842a74bc566fc3b7af4198d7be99966b2bb26";

function Result({ text }: { text: string }) {
  if (!text) return null;
  return <pre className={text.startsWith("FAIL") ? "fail" : text.startsWith("PASS") ? "ok" : ""}>{text}</pre>;
}

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

const bigintJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);

export function CryptoCheck() {
  const [password, setPassword] = useState("");
  const [keyOut, setKeyOut] = useState("");
  const [nodeObject, setNodeObject] = useState("");
  const [decryptOut, setDecryptOut] = useState("");
  const [plain, setPlain] = useState('{"check":"브라우저에서 암호화한 경력 파일 샘플"}');
  const [browserObject, setBrowserObject] = useState("");
  const [contract, setContract] = useState(DEFAULT_CONTRACT);
  const [consentOut, setConsentOut] = useState("");
  const [presentationOut, setPresentationOut] = useState("");

  const key = async (): Promise<KeyPair> => {
    const pair = await loadKeyPair(KEY_ID);
    if (pair === undefined) throw new Error("저장된 키가 없습니다. 먼저 키를 생성하거나 복원하세요.");
    return pair;
  };
  const guard = (set: (s: string) => void, fn: () => Promise<string>) => () => fn().then(set, (e: Error) => set(`FAIL ${e.message}`));

  const generate = guard(setKeyOut, async () => {
    const pair = await generateWorkerKeyPair();
    const backup = await createKeyBackup(pair, password);
    download("slotin-career-key-backup.json", backup);
    const locked = await lockKeyPair(pair);
    await saveKeyPair(KEY_ID, locked);
    const stored = await key();
    return `PASS 키 생성·백업 다운로드·IndexedDB 저장\nprivateKey.extractable = ${stored.privateKey.extractable}\npublicKey = ${toBase64Url(await exportPublicKey(stored.publicKey))}`;
  });
  const reload = guard(setKeyOut, async () => {
    const stored = await key();
    let exportBlocked = false;
    try {
      await crypto.subtle.exportKey("pkcs8", stored.privateKey);
    } catch {
      exportBlocked = true;
    }
    return `${exportBlocked ? "PASS" : "FAIL"} IndexedDB에서 다시 읽음 (비밀키 내보내기 ${exportBlocked ? "차단됨" : "가능함"})\npublicKey = ${toBase64Url(await exportPublicKey(stored.publicKey))}`;
  });
  const restore = (file: File | undefined) =>
    guard(setKeyOut, async () => {
      if (file === undefined) throw new Error("백업 파일을 선택하세요");
      const pair = await restoreKeyBackup(await file.text(), password);
      await saveKeyPair(KEY_ID, pair);
      return `PASS 백업 복원·저장 (extractable = ${pair.privateKey.extractable})\npublicKey = ${toBase64Url(await exportPublicKey(pair.publicKey))}`;
    })();

  const decryptNode = guard(setDecryptOut, async () => {
    const bytes = await decryptFile(suite, await key(), fromBase64Url(nodeObject.trim()));
    return `PASS Node에서 암호화한 객체를 브라우저에서 복호화\n평문: ${new TextDecoder().decode(bytes)}\nSHA-256: ${await sha256Hex(bytes)}`;
  });
  const encryptBrowser = guard(setBrowserObject, async () => {
    const pair = await key();
    const object = await encryptFile(suite, pair.publicKey, new TextEncoder().encode(plain));
    return toBase64Url(object);
  });

  const signConsent = guard(setConsentOut, async () => {
    const signer = await connectWallet(31337);
    const owner = await signer.getAddress();
    const cid = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
    const domain = domainFor(CONSENT_DOMAIN, 31337, getAddress(contract));
    const value = {
      owner,
      tokenId: 0n,
      targetVersion: 1n,
      jsonHash: keccak256(toUtf8Bytes("browser consent check")),
      cidHash: keccak256(toUtf8Bytes(cid)),
      months: 3n << 32n, // category 3: 3 months
      policyHash: POLICY_HASH,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 24 * 3600),
    };
    const signature = await signer.signTypedData(domain, CONSENT_TYPES, value);
    const recovered = verifyTypedData(domain, CONSENT_TYPES, value, signature);
    const digest = TypedDataEncoder.hash(domain, CONSENT_TYPES, value);
    return `${recovered === owner ? "PASS" : "FAIL"} MetaMask Consent 서명 (복구 주소 ${recovered})\n아래 JSON을 파일로 저장해 contracts의 career-consent-check로 컨트랙트 검증:\n${bigintJson({ domain, value, cid, signature, digest })}`;
  });

  const signPresentation = guard(setPresentationOut, async () => {
    const signer = await connectWallet(31337);
    const owner = await signer.getAddress();
    const verifierKey = await exportPublicKey((await generateWorkerKeyPair()).publicKey);
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const domain = domainFor(PRESENTATION_DOMAIN, 31337, getAddress(contract));
    const value = {
      owner,
      tokenId: 1n,
      version: 1n,
      jsonHash: keccak256(toUtf8Bytes("json")),
      jsonCidHash: keccak256(toUtf8Bytes("bafy-json")),
      pdfCidHash: keccak256(toUtf8Bytes("bafy-pdf")),
      recipientKeyHash: keccak256(verifierKey),
      nonce: `0x${Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")}`,
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + 600),
    };
    const signature = await signer.signTypedData(domain, PRESENTATION_TYPES, value);
    const ok = verifyTypedData(domain, PRESENTATION_TYPES, value, signature) === owner;
    const tampered = verifyTypedData(domain, PRESENTATION_TYPES, { ...value, nonce: keccak256(toUtf8Bytes("other")) }, signature) !== owner;
    const otherKey = verifyTypedData(domain, PRESENTATION_TYPES, { ...value, recipientKeyHash: keccak256(toUtf8Bytes("x")) }, signature) !== owner;
    return `${ok && tampered && otherKey ? "PASS" : "FAIL"} Presentation 서명: 정상 검증 ${ok}, nonce 변조 거부 ${tampered}, 다른 수신자 키 거부 ${otherKey}`;
  });

  return (
    <>
      <section>
        <h2>1. 근로자 암호화 키 (IndexedDB, 비밀번호 백업)</h2>
        <label>백업 비밀번호 (10자 이상, 서버로 보내지 않음)</label>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button onClick={generate}>키 생성 + 백업 다운로드 + 저장</button>
        <button onClick={reload}>IndexedDB에서 다시 읽기</button>
        <label>백업 파일로 복원</label>
        <input type="file" accept="application/json" onChange={(e) => restore(e.target.files?.[0])} />
        <Result text={keyOut} />
      </section>
      <section>
        <h2>2. Node → 브라우저 복호화</h2>
        <p className="muted">backend에서 `npm run career:crypto-check -- encrypt &lt;위 publicKey&gt;`의 출력 붙여넣기</p>
        <textarea value={nodeObject} onChange={(e) => setNodeObject(e.target.value)} />
        <button onClick={decryptNode}>복호화</button>
        <Result text={decryptOut} />
      </section>
      <section>
        <h2>3. 브라우저 → Node 복호화</h2>
        <label>평문</label>
        <input value={plain} onChange={(e) => setPlain(e.target.value)} />
        <button onClick={encryptBrowser}>내 공개키로 암호화</button>
        <p className="muted">출력을 backend `npm run career:crypto-check -- decrypt &lt;백업 파일&gt; &lt;객체&gt;`(비밀번호는 CAREER_BACKUP_PASSWORD)로 복호화</p>
        {browserObject && <textarea readOnly value={browserObject} />}
      </section>
      <section>
        <h2>4. MetaMask EIP-712 서명 (chainId 31337)</h2>
        <label>CareerSBT 주소 (verifyingContract)</label>
        <input value={contract} onChange={(e) => setContract(e.target.value)} />
        <button onClick={signConsent}>Consent 서명</button>
        <Result text={consentOut} />
        <button onClick={signPresentation}>Presentation 서명</button>
        <Result text={presentationOut} />
      </section>
    </>
  );
}
