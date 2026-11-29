/** Admin dashboard: pending reviews, issuances to send, employer-role mismatches. */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { Card, Empty, Metrics, PageTitle, Tag, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api } from "../lib/api.ts";
import { dateTime, shortAddr } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";
import type { Permissions } from "./AdminWorkplaces.tsx";

interface Counts {
  workplaces: { id: number; name: string; workCategoryCode: number; createdAt: string; owner: { email: string } }[];
  applications: { id: number; createdAt: string; worker?: { email: string }; workerId: number }[];
  issuances: { state: string }[];
  revocations: { state: string; initiator: string }[];
  perm: Permissions | null;
}

export function AdminDashboard() {
  const { user } = useSession();
  const navigate = useNavigate();
  const [c, setC] = useState<Counts | null>(null);
  const [msg, setMsg] = useMessage();
  useEffect(() => {
    (async () => {
      const [w, a, i, r, p] = await Promise.all([
        api<{ submissions: Counts["workplaces"] }>("GET", "/admin/workplace-submissions?status=PENDING"),
        api<{ applications: Counts["applications"] }>("GET", "/admin/career-applications?status=PENDING"),
        api<{ issuances: Counts["issuances"] }>("GET", "/admin/credentials/issuances?state=ALL"),
        api<{ revocations: Counts["revocations"] }>("GET", "/admin/credentials/revocations"),
        // the on-chain role comparison may fail alone (node): shown as unknown, never as "0 to handle"
        api<Permissions>("GET", "/admin/employer-permissions").catch((e: Error) => {
          setMsg(`사업주 권한 상태를 불러오지 못했습니다: ${e.message}`);
          return null;
        }),
      ]);
      setC({ workplaces: w.submissions, applications: a.applications, issuances: i.issuances, revocations: r.revocations, perm: p });
    })().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;
  const consented = c?.issuances.filter((i) => i.state === "CONSENTED").length ?? 0;
  const revokeToSend = c?.revocations.filter((r) => r.state === "PREPARED" && r.initiator === "ADMIN").length ?? 0;
  const todos: [string, number, string][] = [
    ["사업장 심사 대기", c?.workplaces.length ?? 0, "/admin/workplaces"],
    ["사업주 권한 처리", c?.perm?.mismatches ?? 0, "/admin/workplaces"],
    ["경력 심사 대기", c?.applications.length ?? 0, "/admin/career"],
    ["발급 전송 필요", consented, "/admin/career"],
    ["철회 전송 필요", revokeToSend, "/admin/sbt"],
  ];

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle sub="SlotIn 서비스 운영 현황" title="관리자 대시보드" />
      {c?.perm && !c.perm.adminWallet.matches && <div className="notice error">연결된 지갑이 현재 JobEscrow 관리자({shortAddr(c.perm.adminWallet.onchainAdmin)})가 아닙니다.</div>}
      <Metrics
        items={[
          { label: "사업장 심사 대기", value: c ? c.workplaces.length : "-" },
          { label: "경력 심사 대기", value: c ? c.applications.length : "-" },
          { label: "근로자 동의 대기", value: c ? c.issuances.filter((i) => i.state === "PREPARED").length : "-" },
          { label: "발급 전송 필요", value: c ? consented : "-", warn: consented > 0 },
        ]}
      />
      <div className="layout">
        <div className="stack">
          <Card title="사업장 심사 대기" action={<button type="button" className="btn small" onClick={() => navigate("/admin/workplaces")}>전체 보기</button>}>
            {!c || c.workplaces.length === 0 ? (
              <Empty>대기 중인 신청이 없습니다.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>사업장</th>
                      <th>업종</th>
                      <th>신청자</th>
                      <th>접수</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.workplaces.slice(0, 6).map((w) => (
                      <tr key={w.id}>
                        <td>{w.name}</td>
                        <td>{CATEGORY[w.workCategoryCode - 1]}</td>
                        <td>{w.owner.email}</td>
                        <td>{dateTime(w.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <Card title="경력 심사 대기" action={<button type="button" className="btn small" onClick={() => navigate("/admin/career")}>전체 보기</button>}>
            {!c || c.applications.length === 0 ? (
              <Empty>대기 중인 신청이 없습니다.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>신청자</th>
                      <th>신청</th>
                      <th>접수</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.applications.slice(0, 6).map((a) => (
                      <tr key={a.id}>
                        <td>{a.worker?.email ?? `근로자 #${a.workerId}`}</td>
                        <td>신청 #{a.id}</td>
                        <td>{dateTime(a.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
        <Card title="지금 할 일" action={<b className="blue">{todos.reduce((n, t) => n + t[1], 0)}건</b>}>
          {todos.map(([label, n, to], i) => (
            <button key={label} type="button" className={`todo ${i === 0 ? "first" : ""}`} onClick={() => navigate(to)}>
              <div className="row">
                <span>{label}</span>
                {n > 0 ? <Tag tone="warn">{n}건</Tag> : <span className="muted small">없음</span>}
              </div>
            </button>
          ))}
        </Card>
      </div>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
