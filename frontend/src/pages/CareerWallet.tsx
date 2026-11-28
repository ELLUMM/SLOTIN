/**
 * "경력증명 지갑" (DECISIONS.md §15.8). The direct check works without the SlotIn backend: the chain (MetaMask's
 * provider, official contract fixed at build time) and IPFS gateways only, with this browser's key or a backup.
 * A REVOKED credential is shown as not valid even when its files open. When signed in as a worker, the SlotIn
 * summary (status, months, issuance history) and the revocation reason are shown as extra information.
 * An external verification request link pasted here opens the response page (/share).
 */
import { keccak256 } from "ethers";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { restoreKeyBackup, type KeyPair } from "../../../shared/career/container.ts";
import { fetchFromGateways, verifyOwnCredential, type WalletResult } from "../../../shared/career/verify.ts";
import { useSession } from "../App.tsx";
import { Card, PageTitle, Tag } from "../components/ui.tsx";
import type { CareerSummaryData } from "../components/worker.tsx";
import { api } from "../lib/api.ts";
import { careerReader, GATEWAYS, TRUST } from "../lib/career-chain.ts";
import { validMonths } from "../lib/career-status.ts";
import { loadKeyPair, saveKeyPair, suite, walletKeyId } from "../lib/career-crypto.ts";
import { dateOnly, shortAddr } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { browserProvider } from "../lib/wallet.ts";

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
  history: { version: number; by: "HOLDER" | "ADMIN"; txHash: string }[];
}
interface Issuance {
  id: number;
  state: string;
  kind: string;
  targetVersion: number;
  confirmedAt: string | null;
  createdAt: string;
}
const VERDICT = {
  VALID: ["ok", "유효한 경력증명입니다"],
  REVOKED: ["fail", "철회된 경력증명입니다 — 유효한 증명으로 인정되지 않습니다"],
  NONE: ["muted", "이 지갑에는 발급된 경력증명이 없습니다"],
  INVALID: ["fail", "검증에 실패했습니다 — 아래 항목을 확인하세요"],
} as const;

export function CareerWallet() {
  const { user } = useSession();
  const navigate = useNavigate();
  const isWorker = user?.role === "WORKER" && !!user.walletAddress;
  const [summary, setSummary] = useState<CareerSummaryData | null>(null);
  const [issuances, setIssuances] = useState<Issuance[]>([]);
  const [revocations, setRevocations] = useState<Revocations | null>(null);
  const [wallet, setWallet] = useState<string | null>(null);
  const [needKey, setNeedKey] = useState(false);
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<WalletResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [requestLink, setRequestLink] = useState("");

  useEffect(() => {
    if (!isWorker) return;
    api<{ summary: CareerSummaryData | null }>("GET", "/career/summary").then((r) => setSummary(r.summary), () => setSummary(null));
    api<{ issuances: Issuance[] }>("GET", "/credentials/issuances").then((r) => setIssuances(r.issuances), () => {});
    api<Revocations>("GET", "/credentials/revocations").then(setRevocations, () => {});
  }, [isWorker]);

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
      setPassword("");
      await run(pair);
    } catch (e) {
      setError(`복원 실패: ${(e as Error).message}`);
    }
  }

  const openRequest = () => {
    const i = requestLink.indexOf("#");
    if (i < 0 || requestLink.slice(i + 1).length === 0) return setError("검증 요청 링크 전체를 붙여넣으세요.");
    navigate(`/share${requestLink.slice(i)}`);
  };

  const ext = summary?.external;
  const active = ext?.state === "ACTIVE";
  // valid months only: an ACTIVE credential (SlotIn summary) or a VALID direct verification; a revoked one has none
  const months = validMonths(ext) ?? (result?.verdict === "VALID" ? result.months : null);
  const confirmed = issuances.filter((i) => i.state === "CONFIRMED").sort((a, b) => b.targetVersion - a.targetVersion);
  const firstIssued = confirmed.at(-1)?.confirmedAt ?? null;
  const lastUpdated = confirmed[0]?.confirmedAt ?? null;
  const tokenId = ext && "tokenId" in ext ? ext.tokenId : result?.tokenId;
  const version = ext && "version" in ext ? ext.version : result?.version;
  const lastRevocation = revocations?.revocations.filter((r) => r.state === "CONFIRMED").at(-1);
  const showRevoked = ext?.state === "REVOKED" || result?.verdict === "REVOKED";

  return (
    <>
      <PageTitle title="경력증명 지갑" />
      <div className="stack">
        {isWorker && (
          <div className="sbt">
            <div className="row">
              {active ? <Tag tone="ok">✓ 유효</Tag> : ext?.state === "REVOKED" ? <Tag tone="bad">철회됨</Tag> : <Tag tone="gray">{ext?.state === "NONE" ? "발급 전" : ext ? "조회 실패" : "조회 중"}</Tag>}
              <span className="muted">
                SlotIn CareerSBT{tokenId ? ` · #${tokenId}` : ""}
                {version ? ` · 버전 ${version}` : ""}
              </span>
            </div>
            <div className="sbt-months">
              {CATEGORY.map((c, i) => (
                <div key={c}>
                  <span className="label">{c}</span>
                  <br />
                  <b>{months ? `${months[i]}개월` : "-"}</b>
                </div>
              ))}
            </div>
            <hr className="rule" />
            <div className="row">
              <span className="muted">인정 개월 기준</span>
              <span className="muted">{lastUpdated ? `갱신 ${dateOnly(lastUpdated)}` : ""}</span>
            </div>
          </div>
        )}

        {showRevoked && revocations && (
          <div className="notice warn">
            {revocations.reasonRecorded && lastRevocation ? (
              <>
                철회 기록 (SlotIn, 본인만 열람): {lastRevocation.initiator === "HOLDER" ? "본인 철회" : "관리자 철회"} · {REASON[lastRevocation.reasonCode] ?? lastRevocation.reasonCode}
                {lastRevocation.reasonDetail ? ` — ${lastRevocation.reasonDetail}` : " (사유 없음)"}
              </>
            ) : (
              "SlotIn에 기록된 철회 사유가 없습니다."
            )}
          </div>
        )}

        {isWorker && (
          <Card title="경력증명 발급 정보">
            <div className="info-grid">
              <div>
                <span className="label">발급 기관</span>
                <br />
                <b>SlotIn</b>
              </div>
              <div>
                <span className="label">최초 발급일</span>
                <br />
                <b>{dateOnly(firstIssued)}</b>
              </div>
              <div>
                <span className="label">최근 갱신일</span>
                <br />
                <b>{dateOnly(lastUpdated)}</b>
              </div>
              <div>
                <span className="label">소유 지갑</span>
                <br />
                <b>{shortAddr(user!.walletAddress)}</b>
              </div>
              <div>
                <span className="label">증명 유형</span>
                <br />
                <b>Soulbound Token (SBT)</b>
              </div>
              <div>
                <span className="label">양도 가능 여부</span>
                <br />
                <b>양도 불가</b>
              </div>
            </div>
          </Card>
        )}

        {isWorker && confirmed.length > 0 && (
          <Card title="발급 및 갱신 이력">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>버전</th>
                    <th>구분</th>
                    <th>처리 일자</th>
                    <th>상태</th>
                  </tr>
                </thead>
                <tbody>
                  {confirmed.map((i, k) => {
                    const revokedThis = revocations?.history.some((h) => h.version === i.targetVersion);
                    return (
                      <tr key={i.id}>
                        <td>Version {i.targetVersion}</td>
                        <td>{i.kind === "ISSUE" ? "최초 발급" : "경력 갱신"}</td>
                        <td>{dateOnly(i.confirmedAt)}</td>
                        <td>{revokedThis ? <Tag tone="bad">철회됨</Tag> : k === 0 && active ? <Tag tone="ok">현재 버전</Tag> : <span className="muted">이전 버전</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        <Card title="직접 검증" action={<button type="button" className="btn primary" disabled={busy} onClick={() => run()}>{busy ? "확인 중…" : "MetaMask 연결 후 확인"}</button>}>
          <p className="muted small">SlotIn 서버 없이 블록체인과 IPFS만으로 내 경력증명 파일을 열고 확인합니다.</p>
          {wallet && <p className="small gap-top">지갑 <span className="mono">{wallet}</span></p>}
          {needKey && (
            <div className="grid2 gap-top">
              <label className="field">
                백업 비밀번호
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <label className="field">
                키 백업 파일
                <input type="file" accept="application/json" onChange={(e) => restore(e.target.files?.[0])} />
              </label>
            </div>
          )}
          {error && <div className="notice error gap-top">{error}</div>}
          {result && (
            <div className="stack gap-top">
              <h3 className={VERDICT[result.verdict][0]}>{VERDICT[result.verdict][1]}</h3>
              {result.tokenId && (
                <p className="muted small">
                  토큰 #{result.tokenId} · 온체인 버전 {result.version}
                </p>
              )}
              {result.document && (
                <>
                  <p>
                    {result.verdict === "REVOKED" ? "철회 전 경력 내용 (참고용, 유효하지 않음)" : "경력 내용"} · 성명 {result.document.subjectName} · 심사일 {result.document.reviewedAt}
                  </p>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>사업장</th>
                          <th>업종</th>
                          <th>직무</th>
                          <th>인정 연월</th>
                        </tr>
                      </thead>
                      <tbody>
                        {Object.values(result.document.careers).map((c, i) => (
                          <tr key={i}>
                            <td>{c.workplaceName}</td>
                            <td>{CATEGORY[Number(c.workCategoryCode) - 1]}</td>
                            <td>{c.jobTitle ?? "-"}</td>
                            <td>{c.verifiedMonths}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {pdfUrl && (
                    <a href={pdfUrl} target="_blank" rel="noreferrer">
                      증빙 PDF 열기
                    </a>
                  )}
                </>
              )}
              <ul className="checks">
                {result.checks.map((c, i) => (
                  <li key={i}>
                    <span>
                      {c.name}
                      {c.detail && <span className="muted small"> ({c.detail})</span>}
                    </span>
                    <b className={c.ok ? "ok" : "fail"}>{c.ok ? "통과" : "실패"}</b>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="muted small gap-top">
            공식 컨트랙트 {TRUST ? <span className="mono">{TRUST.address}</span> : "설정 없음"} (chain {TRUST?.chainId ?? "-"})
          </p>
        </Card>

        <Card title="외부 검증 요청">
          <label className="field">
            요청 링크
            <div className="inline-field">
              <input className="input" value={requestLink} placeholder="검증 요청 링크 붙여넣기" onChange={(e) => setRequestLink(e.target.value)} />
              <button type="button" className="btn primary" disabled={requestLink.trim() === "" || (isWorker && ext?.state === "REVOKED")} onClick={openRequest}>
                응답 만들기
              </button>
            </div>
          </label>
          <p className="muted small">기업이 보낸 링크로 경력증명을 공유합니다. 유효한 경력증명만 공유할 수 있습니다.</p>
        </Card>
      </div>
    </>
  );
}
