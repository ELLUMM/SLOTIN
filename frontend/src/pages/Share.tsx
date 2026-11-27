/**
 * Worker side of an external presentation (DECISIONS.md §15.8). Opened from the verifier's request link
 * (/share#<request>). Works without the SlotIn backend: MetaMask (chain reads + signature), this browser's
 * key (IndexedDB) and IPFS gateways only. Only a VALID (ACTIVE, fully checked) credential can be shared; both
 * file keys (JSON and PDF) are sealed to the verifier's key (no file selection).
 */
import { keccak256 } from "ethers";
import { useMemo, useState } from "react";
import { createResponse, decodeRequest, encodeResponse, recipientKeyHash, type PresentationRequest } from "../../../shared/career/presentation.ts";
import { fetchFromGateways, verifyOwnCredential, type WalletResult } from "../../../shared/career/verify.ts";
import { careerReader, GATEWAYS, TRUST } from "../lib/career-chain.ts";
import { loadKeyPair, suite, walletKeyId } from "../lib/career-crypto.ts";
import { browserProvider } from "../lib/wallet.ts";

const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];

export function Share() {
  const parsed = useMemo((): { request?: PresentationRequest; error?: string } => {
    try {
      return { request: decodeRequest(location.hash.replace(/^#/, "")) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, []);
  const [own, setOwn] = useState<{ address: string; result: WalletResult } | null>(null);
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  if (parsed.error || !parsed.request) return <section className="fail">요청 링크가 올바르지 않습니다: {parsed.error}</section>;
  const req = parsed.request;
  const expired = Date.now() / 1000 >= req.expiresAt;
  const wrongContract = TRUST === null || req.chainId !== TRUST.chainId || req.contract.toLowerCase() !== TRUST.address.toLowerCase();

  const check = async () => {
    setMsg("");
    setBusy(true);
    try {
      const provider = browserProvider();
      const [address] = (await provider.send("eth_requestAccounts", [])) as string[];
      const keys = await loadKeyPair(walletKeyId(address));
      if (keys === undefined) throw new Error("이 브라우저에 이 지갑의 암호화 키가 없습니다. My Career Wallet에서 백업으로 복원한 뒤 다시 여세요.");
      const result = await verifyOwnCredential({ owner: address, trust: TRUST!, reader: careerReader(provider, TRUST!), fetchObject: (cid) => fetchFromGateways(GATEWAYS, cid), suite, keys, keccak256 });
      setOwn({ address, result });
    } catch (e) {
      setMsg(`실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const respond = async () => {
    if (own === null || own.result.verdict !== "VALID") return;
    setBusy(true);
    try {
      const provider = browserProvider();
      const signer = await provider.getSigner();
      if ((await signer.getAddress()).toLowerCase() !== own.address.toLowerCase()) throw new Error("MetaMask 계정이 바뀌었습니다. 처음 확인한 지갑으로 전환하세요.");
      const reader = careerReader(provider, TRUST!);
      const tokenId = BigInt(own.result.tokenId!);
      const c = await reader.credentialOf(tokenId);
      const jsonObj = await fetchFromGateways(GATEWAYS, c.jsonCid);
      const pdfObj = await fetchFromGateways(GATEWAYS, own.result.document!.evidence.cid);
      if (jsonObj === null || pdfObj === null) throw new Error("IPFS에서 파일을 받지 못했습니다");
      const response = await createResponse({
        request: req,
        trust: TRUST!,
        owner: own.address,
        tokenId,
        credentialVersion: c.version,
        jsonHash: c.jsonHash,
        jsonCid: c.jsonCid,
        document: own.result.document!,
        jsonObject: jsonObj.bytes,
        pdfObject: pdfObj.bytes,
        keys: (await loadKeyPair(walletKeyId(own.address)))!,
        suite,
        keccak256,
        nowSeconds: Math.floor(Date.now() / 1000),
        sign: (d, t, v) => signer.signTypedData(d, t, v),
      });
      setCode(encodeResponse(response));
    } catch (e) {
      const rejected = (e as { code?: string }).code === "ACTION_REJECTED";
      setMsg(rejected ? "MetaMask에서 서명을 거부했습니다." : `실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section>
        <h2>경력증명 상세 확인 요청</h2>
        <p>요청자: {req.label ?? "(이름 없음)"} — 표시 이름은 요청자가 직접 입력한 것으로 검증되지 않습니다.</p>
        <p>
          유효 시간: {new Date(req.expiresAt * 1000).toLocaleString()}까지 {expired && <span className="fail">(만료됨 — 새 링크를 요청하세요)</span>}
        </p>
        <p className="muted">요청자 키 지문: {recipientKeyHash(req.recipientKey, keccak256).slice(0, 18)}… · nonce {req.nonce.slice(0, 18)}…</p>
        {wrongContract && <p className="fail">이 요청은 SlotIn 공식 CareerSBT에 대한 요청이 아닙니다.</p>}
        <button disabled={busy || expired || wrongContract} onClick={check}>
          MetaMask 연결 후 내 경력증명 확인
        </button>
      </section>

      {own && (
        <section>
          {own.result.verdict === "VALID" ? (
            <>
              <h2 className="ok">공유할 경력증명 (유효, 버전 {own.result.version})</h2>
              <ul>
                {Object.values(own.result.document!.careers).map((c, i) => (
                  <li key={i}>
                    {c.workplaceName} · {CATEGORY[Number(c.workCategoryCode) - 1]} · {c.verifiedMonths}
                  </li>
                ))}
              </ul>
              <p>공유 범위: 경력 JSON 전체(성명 포함)와 증빙 PDF 전체. 파일을 골라 공유하는 기능은 없습니다.</p>
              <p className="fail">
                주의: 공유한 파일 키는 회수할 수 없습니다. 유효 시간은 이 제시가 증명으로 인정되는 기간을 제한할 뿐이며, 요청자가 이미 받은 키와 내용, 직접 저장한 사본까지 회수하지는 않습니다.
              </p>
              <button disabled={busy || expired} onClick={respond}>
                동의하고 응답 코드 만들기 (MetaMask 서명, 가스 없음)
              </button>
            </>
          ) : (
            <p className="fail">유효한 경력증명만 공유할 수 있습니다 (현재: {own.result.verdict}). My Career Wallet에서 상태를 확인하세요.</p>
          )}
        </section>
      )}

      {code && (
        <section>
          <h2>응답 코드</h2>
          <p className="muted">이 코드를 요청자에게 전달하세요. 코드는 요청자의 임시 키로만 열 수 있습니다.</p>
          <textarea readOnly value={code} style={{ minHeight: 140 }} />
          <button onClick={() => navigator.clipboard.writeText(code).then(() => setMsg("응답 코드를 복사했습니다."))}>복사</button>
        </section>
      )}
      {msg && <p className={msg.startsWith("실패") ? "fail" : ""}>{msg}</p>}
    </>
  );
}
