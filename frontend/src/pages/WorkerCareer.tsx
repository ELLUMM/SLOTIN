/**
 * Worker career screens (DECISIONS.md §15.2-15.6): encryption key (generate + backup, restore, register with
 * the linked wallet's signature bound to the current registration), one-PDF application, and consent: the
 * browser fetches the real IPFS objects, decrypts them, checks the JSON (values, PDF SHA-256, CID) and only
 * then signs the EIP-712 consent with the jsonHash it computed itself. The worker can also revoke their own
 * CareerSBT without admin approval (revokeByHolder, gas-sponsored; DECISIONS.md §16 E1).
 */
import { WorkerHistoryPanel } from "../components/History.tsx";
import { BrowserProvider, Contract, keccak256 } from "ethers";
import { useEffect, useState } from "react";
import { createKeyBackup, decryptFile, exportPublicKey, generateWorkerKeyPair, lockKeyPair, pdfDecryptionProof, restoreKeyBackup, sha256Hex, toBase64Url, type KeyPair } from "../../../shared/career/container.ts";
import { computeCredentialHash, type CredentialDocument, decodeMonths, parseCredentialJson } from "../../../shared/career/credential.ts";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor, encryptionKeyMessage } from "../../../shared/career/typed-data.ts";
import { fetchFromGateways } from "../../../shared/career/verify.ts";
import { useSession } from "../App.tsx";
import { api, appConfig, appGateways, upload } from "../lib/api.ts";
import { CAREER_ABI } from "../lib/career-chain.ts";
import { loadKeyPair, saveKeyPair, suite, walletKeyId } from "../lib/career-crypto.ts";
import { connectLinkedWallet } from "../lib/wallet.ts";
import { relayTx } from "../lib/relay.ts";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { RelayLimitsPanel, useRelayLimits } from "../components/RelayLimits.tsx";
import { APPLICATION_LABEL, ISSUANCE_LABEL } from "./AdminCareer.tsx";

const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

interface Issuance {
  id: number;
  state: string;
  kind: string;
  owner: string;
  tokenId: string | null;
  targetVersion: number;
  jsonCid: string;
  pdfCid: string;
  months: { packed: string; byCategory: number[] } | null;
  proofNonce: string | null;
  deadline: string;
  note: string | null;
}
interface Application {
  id: number;
  status: string;
  createdAt: string;
  rejectReason: string | null;
}

export function WorkerCareer() {
  const { user } = useSession();
  const wallet = user?.walletAddress ?? null;
  const [msg, setMsg] = useState("");
  const [password, setPassword] = useState("");
  const [registered, setRegistered] = useState<string | null>(null);
  const [localKey, setLocalKey] = useState<string | null>(null);
  const [apps, setApps] = useState<Application[]>([]);
  const [issuances, setIssuances] = useState<Issuance[]>([]);
  const [revocations, setRevocations] = useState<{ id: number; initiator: "ADMIN" | "HOLDER"; reasonCode: string; reasonDetail: string | null; state: string; revokedVersion: number; createdAt: string; tx: { function: string; tokenId: string; expectedVersion: number } | null }[]>([]);
  const [history, setHistory] = useState<{ version: number; by: "HOLDER" | "ADMIN"; txHash: string }[]>([]);
  const [reasonRecorded, setReasonRecorded] = useState(true);
  const [revokeText, setRevokeText] = useState("");
  const relayLimits = useRelayLimits();
  const [sbt, setSbt] = useState<{ tokenId: string | null; status: "NONE" | "ACTIVE" | "REVOKED"; version: number } | null>(null);
  const [review, setReview] = useState<{ issuance: Issuance; doc: CredentialDocument; jsonHash: string; pdf: Uint8Array; pdfUrl: string } | null>(null);

  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));

  async function refresh() {
    if (wallet === null) return;
    const k = await api<{ key: { publicKey: string } | null }>("GET", "/encryption-key");
    setRegistered(k.key?.publicKey ?? null);
    const pair = await loadKeyPair(walletKeyId(wallet));
    setLocalKey(pair ? toBase64Url(await exportPublicKey(pair.publicKey)) : null);
    setApps((await api<{ applications: Application[] }>("GET", "/career-applications")).applications);
    setIssuances((await api<{ issuances: Issuance[] }>("GET", "/credentials/issuances")).issuances);
    const r = await api<{ credential: { tokenId: string | null; status: "NONE" | "ACTIVE" | "REVOKED"; version: number }; revocations: typeof revocations; history: typeof history; reasonRecorded: boolean }>("GET", "/credentials/revocations");
    setSbt(r.credential);
    setRevocations(r.revocations);
    setHistory(r.history);
    setReasonRecorded(r.reasonRecorded);
  }
  useEffect(() => {
    refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, [wallet]); // eslint-disable-line react-hooks/exhaustive-deps

  if (user === null || user.role !== "WORKER") return <section>근로자 계정으로 로그인하세요.</section>;
  if (wallet === null) return <section>먼저 지갑을 연결하세요.</section>;

  async function register(pair: KeyPair) {
    const cfg = await appConfig();
    const signer = await connectLinkedWallet(wallet!, cfg.chainId);
    const publicKey = toBase64Url(await exportPublicKey(pair.publicKey));
    const { previous } = await api<{ previous: string }>("GET", "/encryption-key");
    const message = encryptionKeyMessage({ chainId: cfg.chainId, contract: cfg.careerSBT!.address, userId: user!.id, wallet: wallet!, publicKey, previous });
    const signature = await signer.signMessage(message);
    await api("PUT", "/encryption-key", { publicKey, signature });
    await refresh();
  }

  const generate = () =>
    say(
      (async () => {
        const pair = await generateWorkerKeyPair();
        download("slotin-career-key-backup.json", await createKeyBackup(pair, password)); // backup before anything else
        const locked = await lockKeyPair(pair);
        await saveKeyPair(walletKeyId(wallet), locked);
        await register(locked);
      })(),
      "키를 생성하고 백업 파일을 내려받았으며 공개키를 등록했습니다. 백업 파일과 비밀번호를 안전하게 보관하세요.",
    );
  const restore = (file: File | undefined) =>
    file &&
    say(
      (async () => {
        const pair = await restoreKeyBackup(await file.text(), password);
        await saveKeyPair(walletKeyId(wallet), pair);
        await refresh();
      })(),
      "백업에서 키를 복원했습니다.",
    );

  const apply = (file: File | undefined) => file && say(upload("/career-applications", "document", file).then(refresh), "경력 신청을 제출했습니다.");

  /** Fetch + decrypt + check both real IPFS objects before showing the consent button. */
  const open = (i: Issuance) =>
    say(
      (async () => {
        const pair = await loadKeyPair(walletKeyId(wallet));
        if (pair === undefined) throw new Error("이 브라우저에 암호화 키가 없습니다. 백업으로 복원하세요.");
        const gateways = appGateways(await appConfig());
        const jsonObj = await fetchFromGateways(gateways, i.jsonCid);
        const pdfObj = await fetchFromGateways(gateways, i.pdfCid);
        if (jsonObj === null || pdfObj === null) throw new Error("IPFS에서 파일을 받지 못했습니다");
        const doc = parseCredentialJson(new TextDecoder().decode(await decryptFile(suite, pair, jsonObj.bytes)));
        const pdf = await decryptFile(suite, pair, pdfObj.bytes);
        if ((await sha256Hex(pdf)) !== doc.evidence.sha256) throw new Error("PDF SHA-256이 경력 JSON과 다릅니다");
        if (doc.evidence.cid !== i.pdfCid) throw new Error("JSON의 PDF CID가 다릅니다");
        if (doc.owner.toLowerCase() !== wallet.toLowerCase() || Number(doc.version) !== i.targetVersion) throw new Error("JSON의 소유자·버전이 다릅니다");
        const months = decodeMonths(BigInt(i.months!.packed));
        if (Object.entries(doc.summary).some(([k, v]) => months[Number(k) - 1] !== Number(v))) throw new Error("JSON 요약 개월 수가 발급 값과 다릅니다");
        const jsonHash = computeCredentialHash(doc, keccak256);
        setReview({ issuance: i, doc, jsonHash, pdf, pdfUrl: URL.createObjectURL(new Blob([new Uint8Array(pdf)], { type: "application/pdf" })) });
      })(),
      "IPFS의 실제 파일을 복호화해 확인했습니다. 내용을 확인한 뒤 동의하세요.",
    );

  const consent = () =>
    review &&
    say(
      (async () => {
        const cfg = await appConfig();
        const i = review.issuance;
        const signer = await connectLinkedWallet(wallet, cfg.chainId);
        const sbt = new Contract(cfg.careerSBT!.address, CAREER_ABI, signer.provider as BrowserProvider);
        const value = {
          owner: i.owner,
          tokenId: i.tokenId === null ? 0n : BigInt(i.tokenId),
          targetVersion: BigInt(i.targetVersion),
          jsonHash: review.jsonHash,
          cidHash: keccak256(new TextEncoder().encode(i.jsonCid)),
          months: BigInt(i.months!.packed),
          policyHash: cfg.careerSBT!.consentPolicyHash,
          nonce: (await sbt.getFunction("consentNonce")(i.owner)) as bigint,
          deadline: BigInt(i.deadline),
        };
        const signature = await signer.signTypedData(domainFor(CONSENT_DOMAIN, cfg.chainId, cfg.careerSBT!.address), CONSENT_TYPES, value);
        await api("POST", `/credentials/issuances/${i.id}/consent`, { jsonHash: review.jsonHash, pdfProof: await pdfDecryptionProof(review.pdf, i.proofNonce!), signature });
        setReview(null);
        await refresh();
      })(),
      "동의를 제출했습니다. 관리자가 발급 트랜잭션을 보내면 확정됩니다.",
    );

  /** E1: record (optional reason) -> confirm -> sign revokeByHolder (relayed) -> report the tx hash */
  const revokeOwn = () =>
    say(
      (async () => {
        if (sbt === null || sbt.status !== "ACTIVE") throw new Error("유효한 경력증명이 없습니다");
        const ok = window.confirm(
          `경력증명(토큰 #${sbt.tokenId}, 버전 ${sbt.version})을 철회합니다.\n\n철회 후에는 공고 지원·채용 자격 증빙과 외부 검증에서 유효하지 않으며, 다시 사용하려면 관리자 재심사와 본인 동의가 필요합니다.\n\n계속할까요?`,
        );
        if (!ok) throw new Error("철회를 취소했습니다");
        const cfg = await appConfig();
        const p = await api<{ revocation: { id: number; tx: { tokenId: string; expectedVersion: number } }; contract: string }>("POST", "/credentials/revocations", revokeText.trim() ? { reasonDetail: revokeText } : {});
        // the on-chain state right before signing: still my token, ACTIVE, the same version
        const chainSbt = new Contract(cfg.careerSBT!.address, CAREER_ABI, new BrowserProvider(window.ethereum!));
        const [owner, c] = await Promise.all([chainSbt.getFunction("ownerOf")(p.revocation.tx.tokenId) as Promise<string>, chainSbt.getFunction("credentialOf")(p.revocation.tx.tokenId) as Promise<{ status: bigint; version: bigint }>]);
        if (owner.toLowerCase() !== wallet!.toLowerCase() || Number(c.status) !== 1 || Number(c.version) !== p.revocation.tx.expectedVersion) {
          throw new Error("온체인 상태가 바뀌어 철회할 수 없습니다. 새로고침하세요.");
        }
        const iface = new Contract(cfg.careerSBT!.address, ["function revokeByHolder(uint256 tokenId, uint32 expectedVersion)"]).interface;
        const { hash } = await relayTx({ to: cfg.careerSBT!.address, data: iface.encodeFunctionData("revokeByHolder", [p.revocation.tx.tokenId, p.revocation.tx.expectedVersion]), fn: "CareerSBT.revokeByHolder", label: "경력증명 직접 철회", linked: wallet! }, setMsg);
        await api("POST", `/credentials/revocations/${p.revocation.id}/submitted`, { txHash: hash });
        setRevokeText("");
        await refresh();
      })(),
      "경력증명을 철회했습니다. 이제 유효한 증명이 아닙니다.",
    );

  const SBT_LABEL = { NONE: ["muted", "발급된 경력증명 없음"], ACTIVE: ["ok", "유효 (ACTIVE)"], REVOKED: ["fail", "철회됨 (REVOKED) — 유효한 증명이 아님"] } as const;
  return (
    <>
      <WalletBanner linked={wallet} />
      <section>
        <WorkerHistoryPanel userId={user.id} title="SlotIn 근무 이력 — 내부 거래 경력 (아래 외부 경력증명 SBT와 별도, SBT를 자동 갱신하지 않음)" />
      </section>
      <section>
        <h2>내 경력증명(SBT) 상태 — 온체인</h2>
        {sbt && (
          <p className={SBT_LABEL[sbt.status][0]}>
            {SBT_LABEL[sbt.status][1]}
            {sbt.tokenId && ` · 토큰 #${sbt.tokenId} · 버전 ${sbt.version}`}
          </p>
        )}
        <p className="muted">경력 신청의 심사 결과(아래 2번)와 별개로, 실제 경력증명의 유효 여부는 블록체인의 SBT 상태로 정해집니다. 자세한 검증은 My Career Wallet에서 할 수 있습니다.</p>
        <h3>경력증명 직접 철회</h3>
        <p className="muted">
          지갑 탈취 우려 등으로 경력증명 사용을 멈추려면 직접 철회할 수 있습니다(관리자 승인 불필요). 철회하면 이 경력증명은 공고 지원·채용 자격 증빙과 외부 검증에서 유효하지 않게 되며, 되돌리려면 관리자 재심사와 본인 동의를 거친 갱신이 필요합니다. 사유는 선택이며 체인에 기록되지 않고 본인과
          관리자만 볼 수 있습니다. 체인에는 철회 사실과 철회한 주체(본인)만 남습니다. 가스비는 SlotIn이 냅니다.
        </p>
        {sbt?.status === "ACTIVE" && (
          <>
            <textarea placeholder="철회 사유 (선택, 500자 이내)" value={revokeText} onChange={(e) => setRevokeText(e.target.value)} maxLength={500} />
            <button onClick={revokeOwn} disabled={relayLimits !== null && relayLimits.usage.generalRemaining === 0}>내 경력증명 철회</button>
            <RelayLimitsPanel limits={relayLimits} />
          </>
        )}
        {history.length > 0 && (
          <ul>
            {history.map((h) => (
              <li key={h.txHash}>
                버전 {h.version}로 철회 · {h.by === "HOLDER" ? "본인 철회" : "관리자 철회"} · tx {h.txHash.slice(0, 10)}…
              </li>
            ))}
          </ul>
        )}
        {sbt?.status === "REVOKED" && !reasonRecorded && <p className="muted">현재 철회에 대한 SlotIn 기록(사유)이 없습니다(예: 컨트랙트 직접 호출).</p>}
        <ul>
          {revocations.map((r) => (
            <li key={r.id}>
              기록 #{r.id} · {r.createdAt.slice(0, 16).replace("T", " ")} · {r.initiator === "HOLDER" ? "본인 철회" : "관리자 철회"} · {({ PREPARED: "서명 전", SUBMITTED: "확인 중", CONFIRMED: "철회 완료", STALE: "무효(상태 변경)", CANCELLED: "취소" } as Record<string, string>)[r.state] ?? r.state}
              {r.initiator === "ADMIN" && ` · 사유 코드 ${r.reasonCode}`}
              {r.reasonDetail && ` · 사유: ${r.reasonDetail}`}
              {r.state === "PREPARED" && r.initiator === "HOLDER" && <button onClick={() => say(api("POST", `/credentials/revocations/${r.id}/cancel`).then(refresh), "철회 기록을 취소했습니다.")}>기록 취소</button>}
              {r.state === "SUBMITTED" && <button onClick={() => say(api("POST", `/credentials/revocations/${r.id}/reconcile`).then(refresh))}>결과 확인</button>}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>1. 경력 파일 암호화 키</h2>
        <p>
          등록된 공개키: {registered ? `${registered.slice(0, 16)}…` : "없음"} · 이 브라우저의 키: {localKey ? `${localKey.slice(0, 16)}…` : "없음"}
          {registered && localKey && registered !== localKey && <span className="fail"> (서로 다름)</span>}
        </p>
        <label>백업 비밀번호 (12자 이상)</label>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button onClick={generate}>새 키 생성·백업·등록</button>
        <label>백업 파일로 이 브라우저에 복원</label>
        <input type="file" accept="application/json" onChange={(e) => restore(e.target.files?.[0])} />
        {localKey && registered !== localKey && <button onClick={() => say(loadKeyPair(walletKeyId(wallet)).then((p) => register(p!)), "공개키를 등록했습니다.")}>이 브라우저의 키를 등록</button>}
        <p className="muted">키 교체는 진행 중인 발급이 없을 때만 가능하며 기존 경력증명은 바뀌지 않습니다. 이전 키로 암호화된 파일은 새 키로 열 수 없습니다.</p>
      </section>

      <section>
        <h2>2. 경력 신청 (전체 근무 이력 PDF 1개) — 서류 심사</h2>
        <input type="file" accept="application/pdf" onChange={(e) => apply(e.target.files?.[0])} />
        <ul>
          {apps.map((a) => (
            <li key={a.id}>
              신청 #{a.id} · 심사 상태: {APPLICATION_LABEL[a.status] ?? a.status} · {a.createdAt.slice(0, 10)}
              {a.rejectReason && ` · 반려 사유: ${a.rejectReason}`}
              {a.status === "PENDING" && <button onClick={() => say(api("POST", `/career-applications/${a.id}/cancel`).then(refresh))}>취소</button>}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>3. 경력증명(SBT) 발급 동의</h2>
        <ul>
          {issuances.map((i) => (
            <li key={i.id}>
              발급 #{i.id} · {i.kind === "ISSUE" ? "최초 발급" : "갱신·재활성화"} v{i.targetVersion} · 발급 상태: {ISSUANCE_LABEL[i.state] ?? i.state}
              {i.note && <span className="muted"> ({i.note})</span>}
              {i.state === "PREPARED" && <button onClick={() => open(i)}>파일 확인</button>}
            </li>
          ))}
        </ul>
        {review && (
          <div>
            <h3>발급될 경력증명 v{review.issuance.targetVersion}</h3>
            <p>성명: {review.doc.subjectName}</p>
            <ul>
              {Object.values(review.doc.careers).map((c, k) => (
                <li key={k}>
                  {c.workplaceName} · {CATEGORY[Number(c.workCategoryCode) - 1]} · {c.verifiedMonths}
                </li>
              ))}
            </ul>
            <p>업종별 개월 수: {review.issuance.months!.byCategory.map((m, k) => `${CATEGORY[k]} ${m}`).join(" / ")}</p>
            <a href={review.pdfUrl} target="_blank" rel="noreferrer">
              증빙 PDF 열기 (IPFS에서 복호화)
            </a>
            <p className="muted">jsonHash(직접 계산): {review.jsonHash}</p>
            <button onClick={consent}>내용에 동의하고 서명</button>
          </div>
        )}
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
