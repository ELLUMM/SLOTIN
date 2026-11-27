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
import { useEffect, useState } from "react";
import { exportPublicKey, generateWorkerKeyPair, lockKeyPair } from "../../../shared/career/container.ts";
import { decodeMonths } from "../../../shared/career/credential.ts";
import { createRequest, encodeRequest, type PresentationResult, verifyResponse } from "../../../shared/career/presentation.ts";
import { fetchFromGateways } from "../../../shared/career/verify.ts";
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

export function VerifyPage() {
  const [address, setAddress] = useState("");
  const [summary, setSummary] = useState<string>("");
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
  if (TRUST === null) return <main><section>이 빌드에 CareerSBT 신뢰 설정이 없습니다.</section></main>;
  const trust = TRUST;

  const lookup = async () => {
    setSummary("");
    try {
      const r = reader();
      if ((await r.codeHash()).toLowerCase() !== trust.runtimeCodeHash.toLowerCase()) throw new Error("공식 CareerSBT 코드가 아닙니다");
      const tokenId = await r.tokenOf(address.trim());
      if (tokenId === 0n) return setSummary("이 지갑에는 SlotIn 경력증명이 없습니다.");
      const c = await r.credentialOf(tokenId);
      const m = decodeMonths(c.months);
      setSummary(`토큰 #${tokenId} · 버전 ${c.version} · ${c.status === 1 ? "유효 (ACTIVE)" : "철회됨 (REVOKED) — 유효하지 않음"}\n업종별 인정 개월 수: ${m.map((x, i) => `${CATEGORY[i]} ${x}`).join(" / ")}`);
    } catch (e) {
      setSummary(`조회 실패: ${(e as Error).message}`);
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

  return (
    <>
      <header>
        <strong>SlotIn 경력증명 검증</strong>
        <span className="muted" style={{ color: "#cfe0ff" }}>
          SlotIn 서버 없이 블록체인과 IPFS로 검증합니다 · CareerSBT {TRUST.address} (chain {TRUST.chainId})
        </span>
      </header>
      <main>
        <section>
          <h2>1. 공개 요약 조회</h2>
          <label>근로자 지갑 주소</label>
          <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x..." />
          <button onClick={lookup}>조회</button>
          {summary && <pre>{summary}</pre>}
        </section>

        <section>
          <h2>2. 상세 확인 요청 링크 만들기</h2>
          <p className="muted">이 브라우저에서 임시 키와 nonce를 만들고, 30분 동안 유효한 요청 링크를 생성합니다. 링크를 근로자에게 전달하세요(메신저 등). 임시 비밀키는 이 브라우저에만 저장됩니다.</p>
          <label>요청자 표시 이름 (선택, 근로자에게 보임)</label>
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} />
          <button onClick={() => newRequest().catch((e: Error) => setMsg(e.message))}>요청 링크 생성</button>
          <ul>
            {requests.map((r) => (
              <li key={r.request.nonce}>
                <label style={{ display: "inline" }}>
                  <input type="radio" style={{ width: "auto" }} checked={selected === r.request.nonce} onChange={() => setSelected(r.request.nonce)} /> {r.request.label ?? "요청"} · 만료 {new Date(r.request.expiresAt * 1000).toLocaleString()} {nowSec() >= r.request.expiresAt && <span className="fail">(만료됨)</span>}
                </label>
                <button onClick={() => navigator.clipboard.writeText(link(r)).then(() => setMsg("요청 링크를 복사했습니다."))}>링크 복사</button>
                <button onClick={() => deleteRequest(r.request.nonce).then(reload)}>삭제</button>
                {selected === r.request.nonce && <textarea readOnly value={link(r)} />}
              </li>
            ))}
          </ul>
        </section>

        <section>
          <h2>3. 응답 코드 검증</h2>
          <label>근로자에게 받은 응답 코드</label>
          <textarea value={code} onChange={(e) => setCode(e.target.value)} />
          <button onClick={verify}>검증</button>
          {msg && <p>{msg}</p>}
        </section>

        {result && (
          <section>
            <h2 className={VERDICT[result.verdict][0]}>{VERDICT[result.verdict][1]}</h2>
            {result.verdict === "EXPIRED" && (
              <p className="muted">
                유효 시간 만료는 이 제시(Presentation)를 증명으로 인정하는 기간이 끝났다는 뜻입니다. 이미 받은 파일 키나 복호화된 내용을 회수하는 기능은 아닙니다. 새 확인이 필요하면 새 요청 링크를 만드세요.
              </p>
            )}
            {result.owner && <p>근로자 지갑: {result.owner}</p>}
            {result.months && <p>온체인 인정 개월 수: {result.months.map((m, i) => `${CATEGORY[i]} ${m}`).join(" / ")}</p>}
            {result.document && (
              <>
                <h3>{result.verdict === "VALID" ? "경력 내용" : "제시된 내용 (참고용 — 유효한 증명 아님)"}</h3>
                <p>성명: {result.document.subjectName} · 심사일: {result.document.reviewedAt} · 버전 {result.document.version}</p>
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
      </main>
    </>
  );
}
