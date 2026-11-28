/**
 * Admin "사업장 심사" and on-chain employer roles (stage 9 API, DECISIONS.md §10-2): review queue with the
 * evidence file, approve / reject (reason), revoke an approved workplace (reason; a pending re-review is
 * cancelled). Approve / reject / revoke need the linked wallet = on-chain admin() (D6).
 * Employer roles: DB approvals vs on-chain isEmployer (GET /admin/employer-permissions); grantEmployer /
 * revokeEmployer are sent with the admin's MetaMask only after re-reading that state right before signing.
 */
import { Contract, Interface } from "ethers";
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { Card, Empty, PageTitle, Tag, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, appConfig, downloadBlobUrl } from "../lib/api.ts";
import { dateOnly, shortAddr } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { sendTx } from "../lib/tx.ts";
import { browserProvider, connectLinkedWallet } from "../lib/wallet.ts";
import { SUBMISSION_LABEL, SUBMISSION_TONE } from "./EmployerWorkplaces.tsx";

const roleIface = new Interface(["function grantEmployer(address account)", "function revokeEmployer(address account)", "function isEmployer(address) view returns (bool)", "function admin() view returns (address)"]);
const TABS: [string, string][] = [
  ["PENDING", "대기"],
  ["APPROVED", "승인"],
  ["REJECTED", "반려"],
  ["REVOKED", "철회"],
  ["ALL", "전체"],
];

interface Submission {
  id: number;
  status: string;
  name: string;
  address: string;
  workCategoryCode: number;
  createdAt: string;
  workplaceId: number;
  businessNumber: string;
  isReReview: boolean;
  rejectReason: string | null;
  owner: { id: number; email: string; walletAddress: string | null };
  evidence: { id: number; deletedAt: string | null }[];
}
export interface Permissions {
  adminWallet: { linkedWallet: string | null; onchainAdmin: string; matches: boolean };
  employers: { userId: number; email: string; walletAddress: string | null; approvedWorkplaces: number; isEmployer: boolean; action: "GRANT_EMPLOYER" | "REVOKE_EMPLOYER" | null }[];
  mismatches: number;
}

export function AdminWorkplaces() {
  const { user } = useSession();
  const [status, setStatus] = useState("PENDING");
  const [subs, setSubs] = useState<Submission[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [perm, setPerm] = useState<Permissions | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg, say] = useMessage();
  async function refresh() {
    const list = (await api<{ submissions: Submission[] }>("GET", `/admin/workplace-submissions?status=${status}`)).submissions;
    setSubs(list);
    setSelected((s) => (s !== null && list.some((x) => x.id === s) ? s : (list[0]?.id ?? null)));
    setPerm(await api<Permissions>("GET", "/admin/employer-permissions"));
  }
  useEffect(() => {
    refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;
  const linked = user.walletAddress ?? "";

  const decide = (path: string, body: unknown, ok: string) => {
    setBusy(true);
    return say(
      (async () => {
        const r = await api<{ employerRole?: { action: string | null } }>("POST", path, body);
        setReason("");
        await refresh();
        if (r.employerRole?.action === "GRANT_EMPLOYER") setMsg(`${ok} 이 사업주에게 온체인 사업주 권한 부여가 필요합니다(상단 알림).`);
        else if (r.employerRole?.action === "REVOKE_EMPLOYER") setMsg(`${ok} 승인 사업장이 없어 온체인 권한 회수가 필요합니다(상단 알림).`);
        else setMsg(ok);
      })(),
    ).finally(() => setBusy(false));
  };

  /** grant / revoke: re-read the DB approvals and the chain right before signing (§10-2) */
  const changeRole = (userId: number) => {
    setBusy(true);
    return say(
      (async () => {
        const fresh = await api<Permissions>("GET", "/admin/employer-permissions");
        setPerm(fresh);
        if (!fresh.adminWallet.matches) throw new Error(`연결된 지갑이 현재 JobEscrow 관리자(${fresh.adminWallet.onchainAdmin})가 아닙니다`);
        const row = fresh.employers.find((e) => e.userId === userId);
        if (row === undefined || row.action === null || row.walletAddress === null) throw new Error("최신 상태에서는 권한 변경이 필요하지 않습니다");
        const cfg = await appConfig();
        const escrow = new Contract(cfg.contracts.JobEscrow.address, roleIface, browserProvider());
        const onchain = (await escrow.getFunction("isEmployer")(row.walletAddress)) as boolean;
        if ((row.action === "GRANT_EMPLOYER") === onchain) throw new Error("체인의 권한 상태가 이미 바뀌었습니다. 새로고침했습니다.");
        const fn = row.action === "GRANT_EMPLOYER" ? "grantEmployer" : "revokeEmployer";
        if (!confirm(`${row.email} (${row.walletAddress})\n승인 사업장 ${row.approvedWorkplaces}개 · 현재 온체인 권한 ${onchain ? "있음" : "없음"}\n${fn === "grantEmployer" ? "사업주 권한을 부여" : "사업주 권한을 회수"}합니다.`)) return;
        const signer = await connectLinkedWallet(linked, cfg.chainId);
        await sendTx(signer, { to: cfg.contracts.JobEscrow.address, data: roleIface.encodeFunctionData(fn, [row.walletAddress]), label: fn === "grantEmployer" ? "사업주 권한 부여" : "사업주 권한 회수", expectedFrom: linked });
        await refresh();
        setMsg(fn === "grantEmployer" ? "온체인 사업주 권한을 부여했습니다." : "온체인 사업주 권한을 회수했습니다.");
      })(),
    ).finally(() => setBusy(false));
  };
  const openFile = (id: number) => say(downloadBlobUrl(`/files/${id}`).then((u) => window.open(u, "_blank")));
  const s = subs.find((x) => x.id === selected) ?? null;
  const roleRows = perm?.employers.filter((e) => e.action !== null) ?? [];

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle title="사업장 심사" />
      {perm && !perm.adminWallet.matches && <div className="notice error">연결된 지갑이 현재 JobEscrow 관리자({shortAddr(perm.adminWallet.onchainAdmin)})가 아니어서 승인·반려·철회를 할 수 없습니다.</div>}
      {roleRows.map((e) => (
        <div key={e.userId} className="notice warn row">
          <span>
            <b>사업주 권한 처리</b> · {e.email} · 승인 사업장 {e.approvedWorkplaces}개 · 온체인 권한 {e.isEmployer ? "있음" : "없음"} → {e.action === "GRANT_EMPLOYER" ? "권한 부여 필요" : "권한 회수 필요"}
          </span>
          <button type="button" className="btn dark small" disabled={busy || e.walletAddress === null} onClick={() => changeRole(e.userId)}>
            {e.action === "GRANT_EMPLOYER" ? "권한 부여 (MetaMask)" : "권한 회수 (MetaMask)"}
          </button>
        </div>
      ))}

      <div className="split">
        <div className="card pad-0">
          <div className="tabs" role="tablist" aria-label="심사 상태">
            {TABS.map(([v, l]) => (
              <button key={v} type="button" role="tab" aria-selected={status === v} className={status === v ? "on" : ""} onClick={() => setStatus(v)}>
                {l}
                {v === status ? ` ${subs.length}` : ""}
              </button>
            ))}
          </div>
          {subs.length === 0 && <Empty>해당 상태의 신청이 없습니다.</Empty>}
          {subs.map((x) => (
            <button key={x.id} type="button" className={`list-item ${x.id === selected ? "on" : ""}`} aria-current={x.id === selected} onClick={() => setSelected(x.id)}>
              <span className="t">{x.name}</span>
              <span className="s">
                {CATEGORY[x.workCategoryCode - 1]} · {x.owner.email} · {x.isReReview ? "정보 변경" : "신규"} · {SUBMISSION_LABEL[x.status] ?? x.status}
              </span>
            </button>
          ))}
        </div>

        <Card>
          {s === null ? (
            <Empty>신청을 선택하세요.</Empty>
          ) : (
            <div className="stack">
              <div className="row">
                <h2>{s.name}</h2>
                <Tag tone={SUBMISSION_TONE[s.status] ?? "gray"}>{SUBMISSION_LABEL[s.status] ?? s.status}</Tag>
              </div>
              {s.isReReview && <div className="notice info">재검토 신청입니다. 승인되면 기존 승인 정보를 대체합니다.</div>}
              <dl className="kv">
                <dt>사업자등록번호</dt>
                <dd>{s.businessNumber}</dd>
                <dt>주소</dt>
                <dd>{s.address}</dd>
                <dt>업종</dt>
                <dd>{CATEGORY[s.workCategoryCode - 1]}</dd>
                <dt>신청자</dt>
                <dd>
                  {s.owner.email} · {s.owner.walletAddress ? shortAddr(s.owner.walletAddress) : "지갑 없음"}
                </dd>
                <dt>신청일</dt>
                <dd>{dateOnly(s.createdAt)}</dd>
                <dt>증빙</dt>
                <dd>
                  {s.evidence.map((f) => (
                    <button key={f.id} type="button" className="btn small" disabled={f.deletedAt !== null} onClick={() => openFile(f.id)}>
                      사업자등록증 {f.deletedAt ? "(삭제됨)" : "열기"}
                    </button>
                  ))}
                </dd>
              </dl>
              {s.rejectReason && <p className="fail small">반려 사유: {s.rejectReason}</p>}
              {(s.status === "PENDING" || s.status === "APPROVED") && (
                <>
                  <label className="field">
                    {s.status === "PENDING" ? "반려 사유" : "승인 철회 사유"}
                    <textarea rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                    <span className="hint">{s.status === "PENDING" ? "반려 시 필수입니다." : "필수입니다. 대기 중인 재검토 신청은 함께 취소됩니다."}</span>
                  </label>
                  <div className="actions right">
                    {s.status === "PENDING" ? (
                      <>
                        <button type="button" className="btn danger" disabled={busy || reason.trim() === ""} onClick={() => decide(`/admin/workplace-submissions/${s.id}/reject`, { reason }, "반려했습니다.")}>
                          반려
                        </button>
                        <button type="button" className="btn primary" disabled={busy} onClick={() => decide(`/admin/workplace-submissions/${s.id}/approve`, {}, "승인했습니다.")}>
                          승인
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn danger" disabled={busy || reason.trim() === ""} onClick={() => decide(`/admin/workplaces/${s.workplaceId}/revoke`, { reason }, "사업장 승인을 철회했습니다.")}>
                        사업장 승인 철회
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </Card>
      </div>

      {perm && (
        <Card title="온체인 사업주 권한 현황" className="gap-top" action={<Tag tone={perm.mismatches > 0 ? "warn" : "ok"}>불일치 {perm.mismatches}건</Tag>}>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>사업주</th>
                  <th>지갑</th>
                  <th>승인 사업장</th>
                  <th>온체인 권한</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {perm.employers.map((e) => (
                  <tr key={e.userId}>
                    <td>{e.email}</td>
                    <td>{e.walletAddress ? shortAddr(e.walletAddress) : "지갑 없음"}</td>
                    <td>{e.approvedWorkplaces}개</td>
                    <td>{e.isEmployer ? "있음" : "없음"}</td>
                    <td className="right">
                      {e.action === null ? (
                        <Tag tone="ok">일치</Tag>
                      ) : (
                        <button type="button" className="btn small dark" disabled={busy} onClick={() => changeRole(e.userId)}>
                          {e.action === "GRANT_EMPLOYER" ? "권한 부여" : "권한 회수"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small gap-top">권한 변경은 관리자 MetaMask로 직접 보내며, 서명 직전에 DB 승인 수와 체인의 권한을 다시 확인합니다.</p>
        </Card>
      )}
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
