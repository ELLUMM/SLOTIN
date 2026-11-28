/**
 * Standalone verifier page (verify.html, DECISIONS.md §15.8). No SlotIn backend, no relay server, no login:
 * the chain is read over a public JSON-RPC (no MetaMask needed) and files over IPFS gateways, with the official
 * CareerSBT fixed at build time. The verifier
 *   1) looks up a wallet's public summary (months per category, status, version),
 *   2) creates a request link (temporary key pair + nonce + 30-minute expiry, kept in this browser), and
 *   3) pastes the worker's response code to verify it.
 * Expiry ends the validity of the presentation only; keys and data already obtained cannot be taken back.
 */
import { Contract, JsonRpcProvider, keccak256, verifyTypedData } from "ethers";
import { type ReactNode, useEffect, useState } from "react";
import { exportPublicKey, generateWorkerKeyPair, lockKeyPair } from "../../../shared/career/container.ts";
import { decodeMonths } from "../../../shared/career/credential.ts";
import { createRequest, encodeRequest, type PresentationResult, verifyResponse } from "../../../shared/career/presentation.ts";
import { fetchFromGateways } from "../../../shared/career/verify.ts";
import logo from "../assets/logo-dark.png";
import { Card, Tag } from "../components/ui.tsx";
import { dateTime } from "../lib/format.ts";
import { CAREER_ABI, GATEWAYS, TRUST } from "../lib/career-chain.ts";
import { suite } from "../lib/career-crypto.ts";
import { deleteRequest, listRequests, saveRequest, type StoredRequest } from "./store.ts";

const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];
const provider = new JsonRpcProvider(__PUBLIC_RPC__, undefined, { staticNetwork: true });
const shareBase = () => __SHARE_URL__ ?? `${location.origin}/share`;
const nowSec = () => Math.floor(Date.now() / 1000);

function reader() {
  const sbt = new Contract(TRUST!.address, CAREER_ABI, provider);
  return {
    chainId: async () => (await provider.getNetwork()).chainId,
    codeHash: async () => keccak256(await provider.getCode(TRUST!.address)),
    tokenOf: (o: string) => sbt.getFunction("tokenOf")(o) as Promise<bigint>,
    ownerOf: (t: bigint) => sbt.getFunction("ownerOf")(t) as Promise<string>,
    credentialOf: async (t: bigint) => {
      const c = await sbt.getFunction("credentialOf")(t);
      return { jsonHash: c.jsonHash as string, months: c.months as bigint, version: Number(c.version), status: Number(c.status), jsonCid: c.jsonCid as string };
    },
  };
}

const VERDICT = {
  VALID: ["ok", "유효한 경력증명입니다"],
  EXPIRED: ["fail", "제시 유효 시간이 지났습니다 — 이 응답 코드는 더 이상 유효한 증명으로 인정되지 않습니다"],
  REVOKED: ["fail", "철회된 경력증명입니다 — 유효하지 않습니다"],
  OUTDATED: ["fail", "더 새로운 버전이 있습니다 — 이 응답은 최신 경력증명이 아닙니다"],
  INVALID: ["fail", "검증 실패 — 아래 항목을 확인하세요"],
} as const;

type Summary = { kind: "found"; tokenId: string; version: number; active: boolean; months: number[] } | { kind: "none" } | { kind: "error"; message: string };

function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="app-header">
        <div className="app-header-inner">
          <span className="app-logo">
            <img src={logo} alt="SlotIn" width={150} height={27} />
          </span>
          <span className="app-nav" />
          <span className="wallet-pill">로그인 없이 · 블록체인 직접 조회</span>
        </div>
      </header>
      <main className="app-main">{children}</main>
    </>
  );
}

export function VerifyPage() {
  const [address, setAddress] = useState("");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [looking, setLooking] = useState(false);
  const [label, setLabel] = useState("");
  const [requests, setRequests] = useState<StoredRequest[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [code, setCode] = useState("");
  const [result, setResult] = useState<PresentationResult | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [msg, setMsg] = useState("");

  const reload = () => listRequests().then((r) => setRequests(r.sort((a, b) => b.createdAt - a.createdAt)));
  useEffect(() => {
    reload().catch(() => {});
  }, []);
  if (TRUST === null)
    return (
      <Shell>
        <div className="notice error">이 빌드에 CareerSBT 신뢰 설정이 없습니다.</div>
      </Shell>
    );
  const trust = TRUST;

  const lookup = async () => {
    setSummary(null);
    if (!/^0x[0-9a-fA-F]{40}$/.test(address.trim())) return setSummary({ kind: "error", message: "올바른 지갑 주소를 입력하세요." });
    setLooking(true);
    try {
      const r = reader();
      if ((await r.codeHash()).toLowerCase() !== trust.runtimeCodeHash.toLowerCase()) throw new Error("공식 CareerSBT 코드가 아닙니다");
      const tokenId = await r.tokenOf(address.trim());
      if (tokenId === 0n) return setSummary({ kind: "none" });
      const c = await r.credentialOf(tokenId);
      setSummary({ kind: "found", tokenId: tokenId.toString(), version: c.version, active: c.status === 1, months: decodeMonths(c.months) });
    } catch (e) {
      setSummary({ kind: "error", message: `조회 실패: ${(e as Error).message}` });
    } finally {
      setLooking(false);
    }
  };

  const newRequest = async () => {
    const recipient = await generateWorkerKeyPair();
    const pub = await exportPublicKey(recipient.publicKey);
    // the private key is kept non-extractable in this browser only
    const locked = await lockKeyPair(recipient);
    const request = createRequest({ trust, recipientPublicKey: pub, nowSeconds: nowSec(), label: label.trim() || undefined });
    await saveRequest({ request, recipient: locked, createdAt: Date.now() });
    setSelected(request.nonce);
    await reload();
  };

  const verify = async () => {
    setMsg("");
    const r = requests.find((x) => x.request.nonce === selected);
    if (r === undefined) return setMsg("검증할 요청을 선택하세요");
    if (code.trim() === "") return setMsg("근로자 응답 코드를 붙여넣으세요");
    try {
      const res = await verifyResponse({ code, request: r.request, recipient: r.recipient, trust, reader: reader(), fetchObject: (cid) => fetchFromGateways(GATEWAYS, cid), suite, keccak256, recoverTypedData: verifyTypedData, nowSeconds: nowSec() });
      setResult(res);
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      setPdfUrl(res.pdf ? URL.createObjectURL(new Blob([new Uint8Array(res.pdf)], { type: "application/pdf" })) : null);
    } catch (e) {
      setMsg(`검증 중 오류: ${(e as Error).message}`);
    }
  };

  const link = (r: StoredRequest) => `${shareBase()}#${encodeRequest(r.request)}`;
  const current = requests.find((x) => x.request.nonce === selected) ?? null;

  return (
    <Shell>
      <div className="title-row">
        <h1>경력증명 확인</h1>
      </div>
      <div className="stack">
        <Card title={<h2><span className="blue">1</span> 공개 요약</h2>}>
          <label className="field">
            지갑 주소
            <div className="inline-field">
              <input className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="근로자 지갑 주소 (0x...)" />
              <button type="button" className="btn primary" disabled={looking} onClick={lookup}>
                조회
              </button>
            </div>
          </label>
          {summary?.kind === "found" && (
            <div className="verify-summary">
              {summary.active ? <Tag tone="ok">✓ 유효 · 버전 {summary.version}</Tag> : <Tag tone="bad">철회됨 · 유효하지 않음</Tag>}
              {CATEGORY.map((c, i) => (
                <span key={c}>
                  {c} <b>{summary.months[i]}</b>
                </span>
              ))}
              <span className="muted small">단위: 개월 · 토큰 #{summary.tokenId}</span>
            </div>
          )}
          {summary?.kind === "none" && <div className="verify-summary muted">해당 지갑에서 경력증명을 찾을 수 없습니다.</div>}
          {summary?.kind === "error" && <p className="fail small">{summary.message}</p>}
        </Card>

        <Card title={<h2><span className="blue">2</span> 상세 검증</h2>}>
          <div className="grid2">
            <label className="field">
              요청자 표시 이름 (선택)
              <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} placeholder="근로자에게 표시됩니다" />
            </label>
            <div className="field">
              요청 링크
              <div className="inline-field">
                <input className="input" readOnly value={current ? link(current) : ""} placeholder="검증 요청 링크를 생성하세요." />
                {current ? (
                  <button type="button" className="btn" onClick={() => navigator.clipboard.writeText(link(current)).then(() => setMsg("요청 링크를 복사했습니다."))}>
                    복사
                  </button>
                ) : null}
                <button type="button" className="btn primary" onClick={() => newRequest().catch((e: Error) => setMsg(e.message))}>
                  새 링크
                </button>
              </div>
              <span className="hint">30분 동안 유효합니다. 링크를 근로자에게 전달하세요. 임시 비밀키는 이 브라우저에만 저장됩니다.</span>
            </div>
          </div>
          {requests.length > 1 && (
            <details>
              <summary>이전 요청 ({requests.length})</summary>
              <div className="table-wrap gap-top">
                <table>
                  <tbody>
                    {requests.map((r) => (
                      <tr key={r.request.nonce}>
                        <td>
                          <label className="check">
                            <input type="radio" name="req" checked={selected === r.request.nonce} onChange={() => setSelected(r.request.nonce)} />
                            {r.request.label ?? "요청"}
                          </label>
                        </td>
                        <td>
                          만료 {dateTime(r.request.expiresAt)} {nowSec() >= r.request.expiresAt && <Tag tone="gray">만료됨</Tag>}
                        </td>
                        <td className="right">
                          <button type="button" className="btn small" onClick={() => deleteRequest(r.request.nonce).then(reload)}>
                            삭제
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <label className="field gap-top">
            근로자 응답 코드
            <textarea className="mono" rows={4} value={code} placeholder="근로자 응답 코드 붙여넣기" onChange={(e) => setCode(e.target.value)} />
          </label>
          <div className="right">
            <button type="button" className="btn primary" disabled={!current} onClick={verify}>
              검증
            </button>
          </div>
          {msg && <p className={`small gap-top ${msg.startsWith("검증 중 오류") ? "fail" : "muted"}`}>{msg}</p>}

          {result && (
            <div className="stack gap-top">
              <hr className="rule" />
              <h3 className={VERDICT[result.verdict][0]}>{VERDICT[result.verdict][1]}</h3>
              {result.verdict === "EXPIRED" && <p className="muted small">유효 시간 만료는 이 제시를 증명으로 인정하는 기간이 끝났다는 뜻이며, 이미 받은 파일 키나 내용을 회수하지는 않습니다. 새 확인이 필요하면 새 요청 링크를 만드세요.</p>}
              <ul className="checks">
                {result.checks.map((c, i) => (
                  <li key={i}>
                    <span>
                      {c.name}
                      {c.detail && <span className="muted small"> ({c.detail})</span>}
                    </span>
                    <b className={c.ok ? "blue" : "fail"}>{c.ok ? "일치" : "불일치"}</b>
                  </li>
                ))}
              </ul>
              {result.owner && <p className="small">근로자 지갑 <span className="mono">{result.owner}</span></p>}
              {result.document && (
                <>
                  <h3>{result.verdict === "VALID" ? "상세 경력 및 증빙 자료" : "제시된 내용 (참고용 — 유효한 증명 아님)"}</h3>
                  <p className="small">
                    성명 {result.document.subjectName} · 심사일 {result.document.reviewedAt} · 버전 {result.document.version}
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
                  {result.months && <p className="small">온체인 인정 개월 수: {result.months.map((m, i) => `${CATEGORY[i]} ${m}`).join(" · ")}</p>}
                  {pdfUrl && (
                    <a href={pdfUrl} target="_blank" rel="noreferrer">
                      경력 증빙 PDF 열기
                    </a>
                  )}
                </>
              )}
            </div>
          )}
        </Card>
        <p className="muted small">
          공식 컨트랙트 <span className="mono">{TRUST.address}</span> (chain {TRUST.chainId}) · SlotIn 서버 없이 블록체인과 IPFS로 검증합니다.
        </p>
      </div>
    </Shell>
  );
}
