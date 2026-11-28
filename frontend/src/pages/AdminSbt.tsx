/**
 * Admin "SBT 관리" (DECISIONS.md §15.7, §15.14, §16 E1): issued career credentials (on-chain token, status,
 * version) and revocations. An admin revocation records an off-chain reason (code + details, never on-chain)
 * and is then sent with the admin's MetaMask; workers may revoke their own credential without approval (shown
 * as "본인 철회").
 */
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { Card, Empty, Metrics, Modal, PageTitle, Tag, type Tone, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, appConfig } from "../lib/api.ts";
import { shortAddr } from "../lib/format.ts";
import { sendTx } from "../lib/tx.ts";
import { connectLinkedWallet } from "../lib/wallet.ts";
import { careerIface } from "./AdminCareer.tsx";

const REASONS = [
  ["ISSUANCE_ERROR", "발급 오류 (SlotIn 측 입력·처리 오류, 증빙 자체는 정상)"],
  ["INVALID_EVIDENCE", "증빙 부적합 (허위·위조·확인 불가·본인 아님)"],
  ["OTHER", "기타 (상세 사유에 기재)"],
] as const;
const REASON_LABEL: Record<string, string> = { ISSUANCE_ERROR: "발급 오류", INVALID_EVIDENCE: "증빙 부적합", WORKER_REQUEST: "본인 요청", OTHER: "기타" };
const REVOCATION_LABEL: Record<string, string> = { PREPARED: "사유 기록 · 철회 전송 필요", SUBMITTED: "트랜잭션 확인 중", CONFIRMED: "철회 완료", STALE: "무효 (버전 변경)", CANCELLED: "취소" };
const REVOCATION_TONE: Record<string, Tone> = { PREPARED: "warn", SUBMITTED: "blue", CONFIRMED: "ok", STALE: "gray", CANCELLED: "gray" };

interface Holder {
  workerId: number;
  email: string;
  wallet: string;
  tokenId: string | null;
  status: string;
  version: number;
}
interface Revocation {
  id: number;
  workerId: number;
  tokenId: string;
  state: string;
  initiator: "ADMIN" | "HOLDER";
  reasonCode: string;
  reasonDetail: string | null;
  note: string | null;
  tx: { tokenId: string; expectedVersion: number } | null;
}

export function AdminSbt() {
  const { user } = useSession();
  const [holders, setHolders] = useState<Holder[]>([]);
  const [revocations, setRevocations] = useState<Revocation[]>([]);
  const [target, setTarget] = useState<Holder | null>(null);
  const [rev, setRev] = useState({ reasonCode: "INVALID_EVIDENCE", reasonDetail: "" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg, say] = useMessage();
  async function refresh() {
    setHolders((await api<{ holders: Holder[] }>("GET", "/admin/credentials/holders")).holders);
    setRevocations((await api<{ revocations: Revocation[] }>("GET", "/admin/credentials/revocations")).revocations);
  }
  useEffect(() => {
    refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;

  const act = (p: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    return say(p(), ok).finally(() => setBusy(false));
  };
  const send = (r: Revocation) =>
    act(async () => {
      const cfg = await appConfig();
      const signer = await connectLinkedWallet(user.walletAddress ?? "", cfg.chainId);
      const tx = await sendTx(signer, { to: cfg.careerSBT!.address, data: careerIface.encodeFunctionData("revoke", [r.tx!.tokenId, r.tx!.expectedVersion]), label: "경력증명 철회", expectedFrom: user.walletAddress });
      await api("POST", `/admin/credentials/revocations/${r.id}/submitted`, { txHash: tx.hash });
      await refresh();
    }, "철회 트랜잭션을 보내고 보고했습니다. 사유는 체인에 기록되지 않습니다.");
  const record = () =>
    target &&
    act(async () => {
      await api("POST", "/admin/credentials/revocations", { workerId: target.workerId, reasonCode: rev.reasonCode, reasonDetail: rev.reasonDetail });
      setTarget(null);
      setRev({ reasonCode: "INVALID_EVIDENCE", reasonDetail: "" });
      await refresh();
    }, "철회 사유를 기록했습니다. 아래 철회 내역에서 MetaMask로 철회를 보내세요.");

  const issued = holders.filter((h) => h.tokenId);
  const emailOf = (workerId: number) => holders.find((h) => h.workerId === workerId)?.email ?? `근로자 #${workerId}`;

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle title="SBT 관리" />
      <Metrics
        items={[
          { label: "유효 경력증명", value: issued.filter((h) => h.status === "ACTIVE").length },
          { label: "철회된 경력증명", value: issued.filter((h) => h.status !== "ACTIVE").length },
          { label: "철회 전송 필요", value: revocations.filter((r) => r.state === "PREPARED" && r.initiator === "ADMIN").length, warn: revocations.some((r) => r.state === "PREPARED" && r.initiator === "ADMIN") },
        ]}
      />
      <div className="stack">
        <Card title="발급된 경력증명">
          {issued.length === 0 ? (
            <Empty>발급된 경력증명이 없습니다.</Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>근로자</th>
                    <th>지갑</th>
                    <th>Token ID</th>
                    <th>버전</th>
                    <th>상태</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {issued.map((h) => (
                    <tr key={h.workerId}>
                      <td>{h.email}</td>
                      <td>{shortAddr(h.wallet)}</td>
                      <td>#{h.tokenId}</td>
                      <td>버전 {h.version}</td>
                      <td>{h.status === "ACTIVE" ? <Tag tone="ok">유효</Tag> : <Tag tone="bad">철회됨</Tag>}</td>
                      <td className="right">
                        {h.status === "ACTIVE" && (
                          <button type="button" className="btn small danger" onClick={() => setTarget(h)}>
                            철회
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
        <Card title="철회 내역">
          {revocations.length === 0 ? (
            <Empty>철회 내역이 없습니다.</Empty>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>근로자</th>
                    <th>주체</th>
                    <th>사유</th>
                    <th>상태</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {[...revocations].reverse().map((r) => (
                    <tr key={r.id}>
                      <td>
                        {emailOf(r.workerId)}
                        <br />
                        <span className="muted small">
                          철회 #{r.id} · 토큰 #{r.tokenId}
                        </span>
                      </td>
                      <td>{r.initiator === "HOLDER" ? "본인 철회" : "관리자 철회"}</td>
                      <td>
                        {REASON_LABEL[r.reasonCode] ?? r.reasonCode}
                        {r.reasonDetail && <span className="muted small"> · {r.reasonDetail}</span>}
                      </td>
                      <td>
                        <Tag tone={REVOCATION_TONE[r.state] ?? "gray"}>{REVOCATION_LABEL[r.state] ?? r.state}</Tag>
                        {r.note && <span className="muted small"> {r.note}</span>}
                      </td>
                      <td className="right">
                        <div className="actions">
                          {r.state === "PREPARED" && r.tx && r.initiator === "ADMIN" && (
                            <>
                              <button type="button" className="btn small dark" disabled={busy} onClick={() => send(r)}>
                                철회 전송 (MetaMask)
                              </button>
                              <button type="button" className="btn small" disabled={busy} onClick={() => act(() => api("POST", `/admin/credentials/revocations/${r.id}/cancel`).then(refresh), "철회 기록을 취소했습니다.")}>
                                취소
                              </button>
                            </>
                          )}
                          {r.state === "SUBMITTED" && (
                            <button type="button" className="btn small" disabled={busy} onClick={() => act(() => api("POST", `/admin/credentials/revocations/${r.id}/reconcile`).then(refresh))}>
                              체인 다시 확인
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small gap-top">철회 사유는 SlotIn에만 기록되며 관리자와 해당 근로자만 볼 수 있습니다. 체인에는 철회 여부와 주체만 남습니다.</p>
        </Card>
      </div>

      <Modal open={target !== null} title="경력증명 철회" onClose={() => setTarget(null)}>
        {target && (
          <div className="stack">
            <p>
              {target.email} · 토큰 #{target.tokenId} · 버전 {target.version}
            </p>
            <label className="field">
              사유 코드
              <select value={rev.reasonCode} onChange={(e) => setRev({ ...rev, reasonCode: e.target.value })}>
                {REASONS.map(([c, t]) => (
                  <option key={c} value={c}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              상세 사유
              <textarea value={rev.reasonDetail} onChange={(e) => setRev({ ...rev, reasonDetail: e.target.value })} />
            </label>
            <p className="muted small">사유를 기록한 뒤 철회 내역에서 관리자 지갑으로 철회 트랜잭션을 보냅니다.</p>
            <div className="row">
              <button type="button" className="btn" onClick={() => setTarget(null)}>
                닫기
              </button>
              <button type="button" className="btn primary" disabled={busy} onClick={record}>
                사유 기록
              </button>
            </div>
          </div>
        )}
      </Modal>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
