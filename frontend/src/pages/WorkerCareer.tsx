/**
 * Worker "내 경력" (DECISIONS.md §15.2-15.6, IMPLEMENTATION_PLAN C2): progress of the career credential, the
 * external certified career (CareerSBT) and the internal SlotIn trade career side by side (kept apart; trades
 * never update the SBT), the encryption key state (managed in the header account menu, AccountMenu.tsx),
 * one-PDF application and consent: the browser fetches the real
 * IPFS objects, decrypts them, checks the JSON (values, PDF SHA-256, CID) and only then signs the EIP-712 consent
 * with the jsonHash it computed itself. The worker can revoke their own CareerSBT (revokeByHolder, sponsored).
 */
import { BrowserProvider, Contract, keccak256 } from "ethers";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { decryptFile, exportPublicKey, pdfDecryptionProof, sha256Hex, toBase64Url } from "../../../shared/career/container.ts";
import { computeCredentialHash, type CredentialDocument, decodeMonths, parseCredentialJson } from "../../../shared/career/credential.ts";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor } from "../../../shared/career/typed-data.ts";
import { fetchFromGateways } from "../../../shared/career/verify.ts";
import { useSession } from "../App.tsx";
import { KEY_CHANGED_EVENT, openAccountDialog } from "../components/AccountMenu.tsx";
import { TradeSummaryView } from "../components/History.tsx";
import { useRelayLimits } from "../components/RelayLimits.tsx";
import { Card, Empty, Modal, PageTitle, Tag, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import type { CareerSummaryData } from "../components/worker.tsx";
import { api, appConfig, appGateways, upload } from "../lib/api.ts";
import { CAREER_ABI } from "../lib/career-chain.ts";
import { applyLabel, careerProgress, validMonths } from "../lib/career-status.ts";
import { loadKeyPair, suite, walletKeyId } from "../lib/career-crypto.ts";
import { dateOnly, dateTime } from "../lib/format.ts";
import { hours } from "../lib/history.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { relayTx } from "../lib/relay.ts";
import { connectLinkedWallet } from "../lib/wallet.ts";
import { APPLICATION_LABEL, ISSUANCE_LABEL } from "./AdminCareer.tsx";

interface Issuance {
  id: number;
  applicationId: number;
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
  createdAt: string;
  confirmedAt: string | null;
}
interface Application {
  id: number;
  status: string;
  createdAt: string;
  rejectReason: string | null;
}
interface Revocation {
  id: number;
  initiator: "ADMIN" | "HOLDER";
  reasonCode: string;
  reasonDetail: string | null;
  state: string;
  revokedVersion: number;
  createdAt: string;
  tx: { function: string; tokenId: string; expectedVersion: number } | null;
}
const REVOCATION_STATE: Record<string, string> = { PREPARED: "서명 전", SUBMITTED: "확인 중", CONFIRMED: "철회 완료", STALE: "무효(상태 변경)", CANCELLED: "취소" };

export function WorkerCareer() {
  const { user } = useSession();
  const wallet = user?.walletAddress ?? null;
  const [msg, setMsg, say] = useMessage();
  const [registered, setRegistered] = useState<string | null>(null);
  const [localKey, setLocalKey] = useState<string | null>(null);
  const [apps, setApps] = useState<Application[]>([]);
  const [issuances, setIssuances] = useState<Issuance[]>([]);
  const [revocations, setRevocations] = useState<Revocation[]>([]);
  const [history, setHistory] = useState<{ version: number; by: "HOLDER" | "ADMIN"; txHash: string }[]>([]);
  const [reasonRecorded, setReasonRecorded] = useState(true);
  const [revokeText, setRevokeText] = useState("");
  const relayLimits = useRelayLimits();
  const [sbt, setSbt] = useState<{ tokenId: string | null; status: "NONE" | "ACTIVE" | "REVOKED"; version: number } | null>(null);
  const [summary, setSummary] = useState<CareerSummaryData | null>(null);
  const [review, setReview] = useState<{ issuance: Issuance; doc: CredentialDocument; jsonHash: string; pdf: Uint8Array; pdfUrl: string } | null>(null);
  const [modal, setModal] = useState<"apply" | "revoke" | null>(null);
  const [busy, setBusy] = useState(false);
  // "/career?consent=<id>" (공고 찾기 > 지금 할 일): open that issuance's review once it is loaded
  const [params, setParams] = useSearchParams();
  const consentParam = useRef(params.get("consent"));
  const openRef = useRef<((i: Issuance) => unknown) | null>(null);

  async function refresh() {
    if (wallet === null) return;
    const k = await api<{ key: { publicKey: string } | null }>("GET", "/encryption-key");
    setRegistered(k.key?.publicKey ?? null);
    const pair = await loadKeyPair(walletKeyId(wallet));
    setLocalKey(pair ? toBase64Url(await exportPublicKey(pair.publicKey)) : null);
    setApps((await api<{ applications: Application[] }>("GET", "/career-applications")).applications);
    setIssuances((await api<{ issuances: Issuance[] }>("GET", "/credentials/issuances")).issuances);
    const r = await api<{ credential: { tokenId: string | null; status: "NONE" | "ACTIVE" | "REVOKED"; version: number }; revocations: Revocation[]; history: typeof history; reasonRecorded: boolean }>("GET", "/credentials/revocations");
    setSbt(r.credential);
    setRevocations(r.revocations);
    setHistory(r.history);
    setReasonRecorded(r.reasonRecorded);
    api<{ summary: CareerSummaryData | null }>("GET", "/career/summary").then((s) => setSummary(s.summary), () => setSummary(null));
  }
  useEffect(() => {
    refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
    // the key is managed in the header account menu; reload the key state when it changes there
    const onKey = () => refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
    window.addEventListener(KEY_CHANGED_EVENT, onKey);
    return () => window.removeEventListener(KEY_CHANGED_EVENT, onKey);
  }, [wallet]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const target = issuances.find((i) => i.state === "PREPARED" && String(i.id) === consentParam.current);
    if (consentParam.current === null || issuances.length === 0) return;
    consentParam.current = null; // only once; a stale link (already consented) just shows the page
    setParams({}, { replace: true });
    if (target) openRef.current?.(target);
  }, [issuances]); // eslint-disable-line react-hooks/exhaustive-deps

  if (user === null) return null;
  if (wallet === null)
    return (
      <>
        <PageTitle title="내 경력" />
        <WalletBanner linked={null} />
      </>
    );

  /** run an action with the busy flag; the message tells progress / result */
  const act = (p: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    return say(p(), ok).finally(() => setBusy(false));
  };

  const apply = (file: File | undefined) =>
    file &&
    act(async () => {
      await upload("/career-applications", "document", file);
      await refresh();
      setModal(null);
    }, "경력 신청을 제출했습니다. 관리자 심사를 기다립니다.");

  /** Fetch + decrypt + check both real IPFS objects before showing the consent button. */
  const open = (i: Issuance) =>
    act(async () => {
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
      setMsg("");
    });

  openRef.current = open;
  const consent = () =>
    review &&
    act(async () => {
      const cfg = await appConfig();
      const i = review.issuance;
      const signer = await connectLinkedWallet(wallet, cfg.chainId);
      const contract = new Contract(cfg.careerSBT!.address, CAREER_ABI, signer.provider as BrowserProvider);
      const value = {
        owner: i.owner,
        tokenId: i.tokenId === null ? 0n : BigInt(i.tokenId),
        targetVersion: BigInt(i.targetVersion),
        jsonHash: review.jsonHash,
        cidHash: keccak256(new TextEncoder().encode(i.jsonCid)),
        months: BigInt(i.months!.packed),
        policyHash: cfg.careerSBT!.consentPolicyHash,
        nonce: (await contract.getFunction("consentNonce")(i.owner)) as bigint,
        deadline: BigInt(i.deadline),
      };
      const signature = await signer.signTypedData(domainFor(CONSENT_DOMAIN, cfg.chainId, cfg.careerSBT!.address), CONSENT_TYPES, value);
      await api("POST", `/credentials/issuances/${i.id}/consent`, { jsonHash: review.jsonHash, pdfProof: await pdfDecryptionProof(review.pdf, i.proofNonce!), signature });
      setReview(null);
      await refresh();
    }, "동의를 제출했습니다. 관리자가 발급 트랜잭션을 보내면 확정됩니다.");

  /** E1: record (optional reason) -> sign revokeByHolder (relayed) -> report the tx hash */
  const revokeOwn = () =>
    act(async () => {
      if (sbt === null || sbt.status !== "ACTIVE") throw new Error("유효한 경력증명이 없습니다");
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
      setModal(null);
      await refresh();
    }, "경력증명을 철회했습니다. 이제 유효한 증명이 아닙니다.");

  // progress steps
  const keyOk = registered !== null && localKey === registered;
  const lastApp = apps.filter((a) => a.status !== "CANCELLED").at(-1);
  const prepared = issuances.find((i) => i.state === "PREPARED");
  // progress of the current application only (its own issuances), independent of the current SBT
  const steps = careerProgress({
    key: keyOk ? "OK" : registered && !localKey ? "MISSING" : registered ? "MISMATCH" : "NONE",
    applications: apps,
    issuances,
    sbt: sbt === null ? null : { status: sbt.status, version: sbt.version },
    date: dateOnly,
  });
  // the arrow sits only on the bar of the last completed step
  const lastDone = steps.map((s) => s.state).lastIndexOf("done");
  const ext = summary?.external;
  // only an ACTIVE credential's months are a valid career; a revoked one shows "no valid credential"
  const months = validMonths(ext);
  const generalBlocked = relayLimits !== null && relayLimits.usage.generalRemaining === 0;

  return (
    <>
      <WalletBanner linked={wallet} />
      <PageTitle
        title="내 경력"
        action={
          <div className="actions">
            <button type="button" className="btn" onClick={() => setModal("apply")}>
              {applyLabel(sbt?.status)}
            </button>
            <Link className="btn primary" to="/my-career">
              경력증명 지갑 열기
            </Link>
          </div>
        }
      />
      <div className="stack">
        <Card title="경력증명 진행">
          <div className="career-progress">
            {steps.map((s, i) => (
              <div key={s.label} className={`pstep ${s.state === "done" ? "done" : s.state === "now" ? "current" : ""} ${i === lastDone ? "arrow" : ""}`}>
                <div className="pbar" />
                <div className={`pstatus ${s.state === "now" ? "orange" : ""}`}>{s.text}</div>
                <div className="pname">{s.label}</div>
              </div>
            ))}
          </div>
          {!keyOk && (
            <div className="notice warn gap-top">
              경력 파일을 받으려면 이 브라우저에 암호화 키가 있어야 합니다.{" "}
              <button type="button" className="link" onClick={() => openAccountDialog("key")}>
                암호화 키 관리 열기
              </button>
            </div>
          )}
          {prepared && (
            <div className="inner gap-top row">
              <span>
                <b>발급 #{prepared.id}</b> {prepared.kind === "ISSUE" ? "최초 발급" : "갱신"} 버전 {prepared.targetVersion} — 내용을 확인하고 동의하세요.
              </span>
              <button type="button" className="btn primary small" disabled={busy} onClick={() => open(prepared)}>
                발급 내용 확인
              </button>
            </div>
          )}
          {lastApp?.status === "REJECTED" && lastApp.rejectReason && <p className="fail small gap-top">반려 사유: {lastApp.rejectReason}</p>}
        </Card>

        <div className="career-summaries">
          <Card className="summary-card" title="경력증명 요약" action={ext?.state === "ACTIVE" ? <span className="green small strong">✓ 유효 · 버전 {ext.version}</span> : ext?.state === "REVOKED" ? <span className="orange small strong">철회됨</span> : null}>
            {months ? (
              <>
                <p className="muted small">업종별 인증 경력</p>
                <div className="career-bars">
                  {CATEGORY.map((name, i) => (
                    <div key={name} className="career-bar">
                      <span>{name}</span>
                      <div className="bar-track">
                        <i style={{ width: `${(months[i] / Math.max(1, ...months)) * 100}%` }} />
                      </div>
                      <b>{months[i]}개월</b>
                    </div>
                  ))}
                </div>
                <div className="summary-footer row">
                  <span className="muted">인증된 업종</span>
                  <b>{months.filter((m) => m > 0).length}개 업종</b>
                </div>
              </>
            ) : (
              <p className="muted small">
                {ext?.state === "UNAVAILABLE"
                  ? "경력증명을 조회하지 못했습니다. 잠시 후 새로고침하세요."
                  : summary === null
                    ? "불러오는 중…"
                    : ext?.state === "REVOKED"
                      ? `유효한 경력증명이 없습니다. 버전 ${ext.version}이 철회되었으며, 재신청 후 새로 발급되면 다시 표시됩니다. 이전 기록은 아래 신청·발급 내역에서 볼 수 있습니다.`
                      : "아직 발급된 경력증명이 없습니다."}
              </p>
            )}
          </Card>
          <TradeSummaryView stats={summary?.stats ?? null} />
        </div>

        <Card title="업종별 경력" action={summary && <span className="muted small">기준 블록 #{summary.basis.blockNumber}</span>}>
          {ext?.state === "UNAVAILABLE" && <div className="notice warn">경력증명 조회 실패(없음으로 처리하지 않음). 잠시 후 새로고침하세요.</div>}
          {ext?.state === "REVOKED" && <div className="notice warn">경력증명이 철회되어 모든 공고에 지원할 수 없습니다(SlotIn 거래 경력이 있어도).</div>}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>업종</th>
                  <th>경력증명</th>
                  <th>SlotIn 거래</th>
                  <th>약정 근무</th>
                  <th>최근 근무</th>
                </tr>
              </thead>
              <tbody>
                {CATEGORY.map((name, i) => {
                  const c = summary?.internal.byCategory.find((x) => x.workCategoryCode === i + 1);
                  return (
                    <tr key={name}>
                      <td>{name}</td>
                      <td>{months ? `${months[i]}개월` : "-"}</td>
                      <td>{c?.count ?? 0}건</td>
                      <td>{c ? hours(c.contractedSeconds) : "-"}</td>
                      <td>{c?.latestWorkEnd ? dateOnly(new Date(Number(c.latestWorkEnd) * 1000).toISOString()) : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="muted small gap-top">경력증명(외부 인증)과 SlotIn 거래 경력은 따로 관리되며, SlotIn 거래는 경력증명을 바꾸지 않습니다. 최근 근무일은 참고용입니다.</p>
        </Card>

        <Card title="신청·발급 내역">
          {apps.length === 0 && issuances.length === 0 ? (
            <Empty>아직 신청 내역이 없습니다.</Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>구분</th>
                    <th>일자</th>
                    <th>상태</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {apps.map((a) => (
                    <tr key={`a${a.id}`}>
                      <td>경력 신청 #{a.id}</td>
                      <td>{dateOnly(a.createdAt)}</td>
                      <td>
                        <Tag tone={a.status === "APPROVED" ? "ok" : a.status === "PENDING" ? "warn" : "gray"}>{APPLICATION_LABEL[a.status] ?? a.status}</Tag>
                      </td>
                      <td className="right">
                        {a.status === "PENDING" && (
                          <button type="button" className="btn small" disabled={busy} onClick={() => act(() => api("POST", `/career-applications/${a.id}/cancel`).then(refresh), "신청을 취소했습니다.")}>
                            취소
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {issuances.map((i) => (
                    <tr key={`i${i.id}`}>
                      <td>
                        {i.kind === "ISSUE" ? "최초 발급" : "갱신"} v{i.targetVersion}
                        {i.note && <span className="muted small"> ({i.note})</span>}
                      </td>
                      <td>{dateOnly(i.confirmedAt ?? i.createdAt)}</td>
                      <td>
                        <Tag tone={i.state === "CONFIRMED" ? "ok" : i.state === "PREPARED" ? "warn" : i.state === "STALE" || i.state === "EXPIRED" ? "gray" : "blue"}>{ISSUANCE_LABEL[i.state] ?? i.state}</Tag>
                      </td>
                      <td className="right">
                        {i.state === "PREPARED" && (
                          <button type="button" className="btn small primary" disabled={busy} onClick={() => open(i)}>
                            확인·동의
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {(revocations.length > 0 || history.length > 0) && (
          <Card title="철회 기록">
            {sbt?.status === "REVOKED" && !reasonRecorded && <p className="muted small">현재 철회에 대한 SlotIn 기록(사유)이 없습니다(예: 컨트랙트 직접 호출).</p>}
            <div className="table-wrap">
              <table>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.txHash}>
                      <td>버전 {h.version} 철회</td>
                      <td>{h.by === "HOLDER" ? "본인 철회" : "관리자 철회"}</td>
                      <td className="mono">{h.txHash.slice(0, 12)}…</td>
                      <td />
                    </tr>
                  ))}
                  {revocations.map((r) => (
                    <tr key={r.id}>
                      <td>
                        기록 #{r.id} · {dateTime(r.createdAt)}
                      </td>
                      <td>
                        {r.initiator === "HOLDER" ? "본인 철회" : `관리자 철회 (${r.reasonCode})`}
                        {r.reasonDetail && <span className="muted small"> · {r.reasonDetail}</span>}
                      </td>
                      <td>{REVOCATION_STATE[r.state] ?? r.state}</td>
                      <td className="right">
                        {r.state === "PREPARED" && r.initiator === "HOLDER" && (
                          <button type="button" className="btn small" onClick={() => act(() => api("POST", `/credentials/revocations/${r.id}/cancel`).then(refresh), "철회 기록을 취소했습니다.")}>
                            기록 취소
                          </button>
                        )}
                        {r.state === "SUBMITTED" && (
                          <button type="button" className="btn small" onClick={() => act(() => api("POST", `/credentials/revocations/${r.id}/reconcile`).then(refresh))}>
                            결과 확인
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        {sbt?.status === "ACTIVE" && (
          <p className="right">
            <button type="button" className="link" onClick={() => setModal("revoke")}>
              경력증명 철회
            </button>
          </p>
        )}
      </div>

      <Modal open={modal === "apply"} title={applyLabel(sbt?.status)} onClose={() => setModal(null)}>
        <div className="stack">
          <p>전체 근무 이력이 담긴 PDF 1개를 제출합니다. 관리자가 서류를 심사한 뒤 경력증명을 발급합니다.</p>
          {!keyOk && <div className="notice warn">암호화 키를 먼저 등록하세요. 발급 파일은 이 키로 암호화됩니다.</div>}
          <label className="field">
            증빙 PDF
            <input type="file" accept="application/pdf" disabled={busy} onChange={(e) => apply(e.target.files?.[0])} />
          </label>
        </div>
      </Modal>

      <Modal open={modal === "revoke"} title="경력증명 철회" onClose={() => setModal(null)}>
        <div className="stack">
          <p>
            경력증명(토큰 #{sbt?.tokenId}, 버전 {sbt?.version})을 철회하면 공고 지원과 외부 검증에서 유효하지 않습니다. 다시 사용하려면 관리자 재심사와 본인 동의가 필요합니다.
          </p>
          <label className="field">
            철회 사유 (선택)
            <textarea value={revokeText} onChange={(e) => setRevokeText(e.target.value)} maxLength={500} />
            <span className="hint">체인에 기록되지 않으며 본인과 관리자만 볼 수 있습니다.</span>
          </label>
          {generalBlocked && <p className="fail small">가스비 대납 잔여 횟수가 없습니다.</p>}
          <div className="row">
            <button type="button" className="btn" onClick={() => setModal(null)}>
              닫기
            </button>
            <button type="button" className="btn primary" disabled={busy || generalBlocked} onClick={revokeOwn}>
              철회 확인
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={review !== null} title={`발급될 경력증명 v${review?.issuance.targetVersion ?? ""}`} onClose={() => setReview(null)} wide>
        {review && (
          <div className="stack">
            <p>
              성명 <b>{review.doc.subjectName}</b>
            </p>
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
                  {Object.values(review.doc.careers).map((c, k) => (
                    <tr key={k}>
                      <td>{c.workplaceName}</td>
                      <td>{CATEGORY[Number(c.workCategoryCode) - 1]}</td>
                      <td>{c.verifiedMonths}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="soft">
              {review.issuance.months!.byCategory.map((m, k) => (
                <span key={k}>
                  {CATEGORY[k]} <b>{m}개월</b>
                  {k < 4 ? " · " : ""}
                </span>
              ))}
            </div>
            <a href={review.pdfUrl} target="_blank" rel="noreferrer">
              증빙 PDF 열기 (IPFS에서 복호화)
            </a>
            <details>
              <summary>jsonHash (직접 계산)</summary>
              <p className="mono gap-top">{review.jsonHash}</p>
            </details>
            <div className="row">
              <button type="button" className="btn" onClick={() => setReview(null)}>
                닫기
              </button>
              <button type="button" className="btn primary" disabled={busy} onClick={consent}>
                내용에 동의하고 서명
              </button>
            </div>
          </div>
        )}
      </Modal>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
