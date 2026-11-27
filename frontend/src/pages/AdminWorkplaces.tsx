/**
 * Admin workplace review and on-chain employer roles (stage 9 API, DECISIONS.md §10-2):
 * review queue with the evidence file, approve / reject (reason), revoke an approved workplace (reason; a
 * pending re-review is cancelled), re-review approval supersedes the previous approval (backend, one
 * transaction). Approve / reject / revoke need the linked wallet = on-chain admin() (D6).
 * Employer roles: DB approvals vs on-chain isEmployer (GET /admin/employer-permissions); grantEmployer /
 * revokeEmployer are sent with the admin's MetaMask only after re-reading that state right before signing.
 */
import { Contract, Interface } from "ethers";
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, appConfig, downloadBlobUrl } from "../lib/api.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { sendTx } from "../lib/tx.ts";
import { browserProvider, connectLinkedWallet } from "../lib/wallet.ts";
import { SUBMISSION_LABEL } from "./EmployerWorkplaces.tsx";

const roleIface = new Interface(["function grantEmployer(address account)", "function revokeEmployer(address account)", "function isEmployer(address) view returns (bool)", "function admin() view returns (address)"]);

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
interface Permissions {
  adminWallet: { linkedWallet: string | null; onchainAdmin: string; matches: boolean };
  employers: { userId: number; email: string; walletAddress: string | null; approvedWorkplaces: number; isEmployer: boolean; action: "GRANT_EMPLOYER" | "REVOKE_EMPLOYER" | null }[];
  mismatches: number;
}

export function AdminWorkplaces() {
  const { user } = useSession();
  const [status, setStatus] = useState("PENDING");
  const [subs, setSubs] = useState<Submission[]>([]);
  const [perm, setPerm] = useState<Permissions | null>(null);
  const [reason, setReason] = useState<Record<number, string>>({});
  const [msg, setMsg] = useState("");
  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));
  async function refresh() {
    setSubs((await api<{ submissions: Submission[] }>("GET", `/admin/workplace-submissions?status=${status}`)).submissions);
    setPerm(await api<Permissions>("GET", "/admin/employer-permissions"));
  }
  useEffect(() => {
    if (user?.role === "ADMIN") refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "ADMIN") return <section>관리자 계정으로 로그인하세요.</section>;
  const linked = user.walletAddress ?? "";

  const decide = (path: string, body: unknown, ok: string) =>
    say(
      (async () => {
        const r = await api<{ employerRole?: { action: string | null } }>("POST", path, body);
        await refresh();
        if (r.employerRole?.action === "GRANT_EMPLOYER") setMsg(`${ok} 이 사업주에게 온체인 사업주 권한 부여가 필요합니다(아래 권한 현황).`);
        else if (r.employerRole?.action === "REVOKE_EMPLOYER") setMsg(`${ok} 승인 사업장이 없어 온체인 권한 회수가 필요합니다(아래 권한 현황).`);
        else setMsg(ok);
      })(),
    );

  /** grant / revoke: re-read the DB approvals and the chain right before signing (§10-2) */
  const changeRole = (userId: number) =>
    say(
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
    );
  const openFile = (id: number) => say(downloadBlobUrl(`/files/${id}`).then((u) => window.open(u, "_blank")));

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <section>
        <h2>사업장 심사</h2>
        {perm && !perm.adminWallet.matches && <p className="fail">연결된 지갑이 현재 JobEscrow 관리자({perm.adminWallet.onchainAdmin})가 아니어서 승인·반려·철회를 할 수 없습니다.</p>}
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED", "ALL"].map((s) => (
            <option key={s} value={s}>
              {s === "ALL" ? "전체" : SUBMISSION_LABEL[s]}
            </option>
          ))}
        </select>
        {subs.length === 0 && <p className="muted">해당 상태의 신청이 없습니다.</p>}
        {subs.map((s) => (
          <div key={s.id} style={{ borderTop: "1px solid #dde1e8", marginTop: 8, paddingTop: 8 }}>
            <strong>
              신청 #{s.id} · 사업장 #{s.workplaceId}
            </strong>{" "}
            · {SUBMISSION_LABEL[s.status] ?? s.status}
            {s.isReReview && <span> · 재검토 신청(승인되면 기존 승인 정보를 대체)</span>}
            <div>
              {s.name} · {s.businessNumber} · {s.address} · 업종 {CATEGORY[s.workCategoryCode - 1]} · 신청자 {s.owner.email} ({s.owner.walletAddress ?? "지갑 없음"})
            </div>
            {s.evidence.map((f) => (
              <button key={f.id} disabled={f.deletedAt !== null} onClick={() => openFile(f.id)}>
                사업자등록증 {f.deletedAt ? "(삭제됨)" : "열기"}
              </button>
            ))}
            {s.status === "PENDING" && (
              <div>
                <button onClick={() => decide(`/admin/workplace-submissions/${s.id}/approve`, {}, "승인했습니다.")}>승인</button>
                <input placeholder="반려 사유 (필수, 500자 이내)" value={reason[s.id] ?? ""} onChange={(e) => setReason({ ...reason, [s.id]: e.target.value })} />
                <button onClick={() => decide(`/admin/workplace-submissions/${s.id}/reject`, { reason: reason[s.id] ?? "" }, "반려했습니다.")}>반려</button>
              </div>
            )}
            {s.status === "APPROVED" && (
              <div>
                <input placeholder="철회 사유 (필수)" value={reason[s.id] ?? ""} onChange={(e) => setReason({ ...reason, [s.id]: e.target.value })} />
                <button onClick={() => decide(`/admin/workplaces/${s.workplaceId}/revoke`, { reason: reason[s.id] ?? "" }, "사업장 승인을 철회했습니다(대기 중인 재검토 신청은 취소).")}>사업장 승인 철회</button>
              </div>
            )}
            {s.rejectReason && <div className="muted">반려 사유: {s.rejectReason}</div>}
          </div>
        ))}
      </section>

      <section>
        <h2>온체인 사업주 권한 현황</h2>
        {perm && (
          <>
            <p className={perm.mismatches > 0 ? "fail" : "ok"}>DB 승인 사업장과 온체인 권한 불일치: {perm.mismatches}건</p>
            <table>
              <tbody>
                {perm.employers.map((e) => (
                  <tr key={e.userId}>
                    <td>{e.email}</td>
                    <td>{e.walletAddress ?? "지갑 없음"}</td>
                    <td>승인 사업장 {e.approvedWorkplaces}개</td>
                    <td>온체인 권한 {e.isEmployer ? "있음" : "없음"}</td>
                    <td>
                      {e.action === "GRANT_EMPLOYER" && <button onClick={() => changeRole(e.userId)}>권한 부여 (grantEmployer)</button>}
                      {e.action === "REVOKE_EMPLOYER" && <button onClick={() => changeRole(e.userId)}>권한 회수 (revokeEmployer)</button>}
                      {e.action === null && <span className="ok">일치</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">권한 변경은 관리자 MetaMask로 직접 보내며, 서명 직전에 DB 승인 수와 체인의 권한을 다시 확인합니다. 계정이 없는 주소의 권한 보유는 거래 이력 조회(B 단계)에서 확인합니다.</p>
          </>
        )}
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
