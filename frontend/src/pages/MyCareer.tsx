/**
 * My Career Wallet (DECISIONS.md §15.8): the worker checks their own CareerSBT credential with the chain
 * (MetaMask's provider, official contract fixed at build time) and IPFS gateways only. No SlotIn backend,
 * database or Pinata key is used, so this page works while SlotIn is down. The key comes from this
 * browser's IndexedDB or a backup file. A REVOKED credential is shown as not valid even when its files open.
 * When the user is signed in as the owner, the revocation reason is fetched from SlotIn as extra information.
 */
import { keccak256 } from "ethers";
import { useState } from "react";
import { restoreKeyBackup, type KeyPair } from "../../../shared/career/container.ts";
import { fetchFromGateways, verifyOwnCredential, type WalletResult } from "../../../shared/career/verify.ts";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { careerReader, GATEWAYS, TRUST } from "../lib/career-chain.ts";
import { loadKeyPair, saveKeyPair, suite, walletKeyId } from "../lib/career-crypto.ts";
import { browserProvider } from "../lib/wallet.ts";

const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];
const REASON: Record<string, string> = {
  ISSUANCE_ERROR: "발급 오류 (SlotIn 측 입력·처리 오류)",
  INVALID_EVIDENCE: "증빙 부적합 (허위·위조·본인 아님 확인)",
  WORKER_REQUEST: "근로자 본인 철회",
  OTHER: "기타",
};

interface Revocations {
  credential: { status: string; version: number };
  reasonRecorded: boolean;
  revocations: { revokedVersion: number; initiator: "ADMIN" | "HOLDER"; state: string; reasonCode: string; reasonDetail: string | null; confirmedAt: string | null }[];
}

export function MyCareer() {
  const { user } = useSession();
  const [wallet, setWallet] = useState<string | null>(null);
  const [needKey, setNeedKey] = useState(false);
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<WalletResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [revocations, setRevocations] = useState<Revocations | null>(null);

  async function run(keys?: KeyPair) {
    setError("");
    setBusy(true);
    try {
      if (TRUST === null) throw new Error("이 빌드에 CareerSBT 신뢰 설정이 없습니다 (배포 기록 없이 빌드됨).");
      const provider = browserProvider();
      const [address] = (await provider.send("eth_requestAccounts", [])) as string[];
      setWallet(address);
      const pair = keys ?? (await loadKeyPair(walletKeyId(address)));
      if (pair === undefined) {
        setNeedKey(true);
        throw new Error("이 브라우저에 이 지갑의 암호화 키가 없습니다. 백업 파일로 복원하세요.");
      }
      const r = await verifyOwnCredential({ owner: address, trust: TRUST, reader: careerReader(provider, TRUST), fetchObject: (cid) => fetchFromGateways(GATEWAYS, cid), suite, keys: pair, keccak256 });
      setResult(r);
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      setPdfUrl(r.pdf ? URL.createObjectURL(new Blob([new Uint8Array(r.pdf)], { type: "application/pdf" })) : null);
      // optional: the reason is SlotIn data, readable only by the owner (backend checks it)
      setRevocations(null);
      if (r.verdict === "REVOKED" && user?.role === "WORKER" && user.walletAddress?.toLowerCase() === address.toLowerCase()) {
        api<Revocations>("GET", "/credentials/revocations").then(setRevocations, () => {});
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function restore(file: File | undefined) {
    if (file === undefined || wallet === null) return;
    try {
      const pair = await restoreKeyBackup(await file.text(), password);
      await saveKeyPair(walletKeyId(wallet), pair);
      setNeedKey(false);
      await run(pair);
    } catch (e) {
      setError(`복원 실패: ${(e as Error).message}`);
    }
  }

  const verdictText = {
    VALID: ["ok", "유효한 경력증명입니다"],
    REVOKED: ["fail", "철회된 경력증명입니다 — 유효한 증명으로 인정되지 않습니다"],
    NONE: ["muted", "이 지갑에는 발급된 경력증명이 없습니다"],
    INVALID: ["fail", "검증에 실패했습니다 — 아래 항목을 확인하세요"],
  } as const;

  return (
    <>
      <section>
        <h2>My Career Wallet</h2>
        <p className="muted">
          SlotIn 서버 없이 블록체인(MetaMask)과 IPFS 게이트웨이만으로 내 경력증명을 확인합니다. 공식 컨트랙트: {TRUST ? `${TRUST.address} (chain ${TRUST.chainId})` : "설정 없음"} · 게이트웨이: {GATEWAYS.join(", ")}
        </p>
        <button disabled={busy} onClick={() => run()}>
          {busy ? "확인 중…" : "MetaMask 연결 후 확인"}
        </button>
        {wallet && <p>지갑: {wallet}</p>}
        {needKey && (
          <div>
            <label>백업 비밀번호</label>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <label>키 백업 파일</label>
            <input type="file" accept="application/json" onChange={(e) => restore(e.target.files?.[0])} />
          </div>
        )}
        {error && <p className="fail">{error}</p>}
      </section>

      {result && (
        <section>
          <h2 className={verdictText[result.verdict][0]}>{verdictText[result.verdict][1]}</h2>
          {result.tokenId && (
            <p>
              토큰 #{result.tokenId} · 온체인 버전 {result.version}
            </p>
          )}
          {result.months && (
            <table>
              <tbody>
                {result.months.map((m, i) => (
                  <tr key={i}>
                    <td>{CATEGORY[i]}</td>
                    <td>{m}개월</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.verdict === "REVOKED" && (
            <div className="fail">
              {revocations ? (
                revocations.reasonRecorded && revocations.revocations.some((r) => r.state === "CONFIRMED") ? (
                  (() => {
                    const last = revocations.revocations.filter((r) => r.state === "CONFIRMED").at(-1)!;
                    return (
                      <p>
                        철회 기록 (SlotIn, 본인만 열람): {last.initiator === "HOLDER" ? "본인 철회" : "관리자 철회"} · {REASON[last.reasonCode]}
                        {last.reasonDetail ? ` — ${last.reasonDetail}` : " (사유 없음)"}
                      </p>
                    );
                  })()
                ) : (
                  <p>SlotIn에 기록된 철회 사유가 없습니다.</p>
                )
              ) : (
                <p className="muted">철회 사유는 체인에 공개되지 않습니다. 본인 계정으로 로그인하면 SlotIn에서 확인할 수 있습니다.</p>
              )}
            </div>
          )}
          {result.document && (
            <>
              <h3>{result.verdict === "REVOKED" ? "철회 전 경력 내용 (참고용, 유효하지 않음)" : "경력 내용"}</h3>
              <p>성명: {result.document.subjectName} · 심사일: {result.document.reviewedAt}</p>
              <ul>
                {Object.values(result.document.careers).map((c, i) => (
                  <li key={i}>
                    {c.workplaceName} · {CATEGORY[Number(c.workCategoryCode) - 1]}
                    {c.jobTitle ? ` · ${c.jobTitle}` : ""} · {c.verifiedMonths}
                  </li>
                ))}
              </ul>
              {pdfUrl && (
                <a href={pdfUrl} target="_blank" rel="noreferrer">
                  증빙 PDF 열기
                </a>
              )}
            </>
          )}
          <h3>검증 항목</h3>
          <ul>
            {result.checks.map((c, i) => (
              <li key={i} className={c.ok ? "ok" : "fail"}>
                {c.ok ? "통과" : "실패"} · {c.name} {c.detail && <span className="muted">({c.detail})</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
