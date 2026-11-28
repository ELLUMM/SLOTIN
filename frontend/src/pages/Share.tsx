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
import { Card, PageTitle, Tag } from "../components/ui.tsx";
import { dateTime } from "../lib/format.ts";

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

  if (parsed.error || !parsed.request)
    return (
      <>
        <PageTitle title="경력증명 공유" />
        <div className="notice error">요청 링크가 올바르지 않습니다: {parsed.error}</div>
      </>
    );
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
      if (keys === undefined) throw new Error("이 브라우저에 이 지갑의 암호화 키가 없습니다. 경력증명 지갑에서 백업으로 복원한 뒤 다시 여세요.");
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
      <PageTitle sub="기업이 보낸 상세 확인 요청" title="경력증명 공유" />
      <div className="stack">
        <Card title="요청 정보">
          <div>
            <div className="detail">
              <span>요청자</span>
              <strong>{req.label ?? "(이름 없음)"}</strong>
            </div>
            <div className="detail">
              <span>유효 시간</span>
              <strong>
                {dateTime(req.expiresAt)}까지 {expired && <Tag tone="bad">만료됨</Tag>}
              </strong>
            </div>
          </div>
          <p className="muted small gap-top">
            표시 이름은 요청자가 직접 입력한 것으로 검증되지 않습니다. 요청자 키 지문 {recipientKeyHash(req.recipientKey, keccak256).slice(0, 18)}…
          </p>
          {wrongContract && <div className="notice error gap-top">이 요청은 SlotIn 공식 경력증명에 대한 요청이 아닙니다.</div>}
          {expired && <div className="notice warn gap-top">요청이 만료되었습니다. 요청자에게 새 링크를 받으세요.</div>}
          <button type="button" className="btn primary gap-top" disabled={busy || expired || wrongContract} onClick={check}>
            MetaMask 연결 후 내 경력증명 확인
          </button>
        </Card>

        {own && (
          <Card title={own.result.verdict === "VALID" ? `공유할 경력증명 (유효, 버전 ${own.result.version})` : "공유할 수 없습니다"}>
            {own.result.verdict === "VALID" ? (
              <div className="stack">
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>사업장</th>
                        <th>업종</th>
                        <th>인정 연월</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.values(own.result.document!.careers).map((c, i) => (
                        <tr key={i}>
                          <td>{c.workplaceName}</td>
                          <td>{CATEGORY[Number(c.workCategoryCode) - 1]}</td>
                          <td>{c.verifiedMonths}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p>공유 범위: 경력 정보 전체(성명 포함)와 증빙 PDF 전체</p>
                <div className="notice warn">공유한 파일 키는 회수할 수 없습니다. 유효 시간은 이 제시가 증명으로 인정되는 기간만 제한하며, 요청자가 이미 받은 내용이나 저장한 사본은 회수되지 않습니다.</div>
                <div>
                  <button type="button" className="btn primary" disabled={busy || expired} onClick={respond}>
                    동의하고 응답 코드 만들기
                  </button>
                </div>
              </div>
            ) : (
              <p className="fail">유효한 경력증명만 공유할 수 있습니다 (현재: {own.result.verdict}). 경력증명 지갑에서 상태를 확인하세요.</p>
            )}
          </Card>
        )}

        {code && (
          <Card title="응답 코드" action={<button type="button" className="btn primary small" onClick={() => navigator.clipboard.writeText(code).then(() => setMsg("응답 코드를 복사했습니다."))}>복사</button>}>
            <p className="muted small">이 코드를 요청자에게 전달하세요. 요청자의 임시 키로만 열 수 있습니다.</p>
            <textarea className="input mono gap-top" readOnly value={code} rows={6} />
          </Card>
        )}
        {msg && <div className={`notice ${msg.startsWith("실패") ? "error" : "ok"}`}>{msg}</div>}
      </div>
    </>
  );
}
