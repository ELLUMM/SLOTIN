/** Employer dashboard: workplaces, open postings, applicants, wages held in escrow, recent trades and to-dos. */
import { Link, useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { EmployerTodo, postingGroup, useEmployerData } from "../components/employer.tsx";
import { TradeSummaryCard } from "../components/History.tsx";
import { GasCard } from "../components/RelayLimits.tsx";
import { Card, Empty, Metrics, PageTitle, Tag, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { shortAddr, slotAmount, workRange } from "../lib/format.ts";

const HELD = ["FUNDED", "OFFERED", "HIRED", "DISPUTED"];

export function EmployerDashboard() {
  const { user } = useSession();
  const navigate = useNavigate();
  const data = useEmployerData();
  const [msg, setMsg] = useMessage();
  if (user === null) return null;

  const rows = data.postings.map((p) => ({ p, g: postingGroup(p, data.applicants[p.id]?.list.length ?? 0) }));
  const open = rows.filter((r) => r.g.group === "모집 중" || r.g.group === "지원자 검토");
  const applicants = open.reduce((n, r) => n + (data.applicants[r.p.id]?.list.length ?? 0), 0);
  const held = data.postings.filter((p) => p.chainJobId && HELD.includes(p.job?.status ?? "")).reduce((sum, p) => sum + BigInt(p.wage), 0n);
  const trades = rows.filter((r) => ["채용 제안", "진행 중인 거래", "완료 승인 대기", "정산 완료"].includes(r.g.group)).sort((a, b) => Number(b.p.workStart) - Number(a.p.workStart));
  const count = (...g: string[]) => rows.filter((r) => g.includes(r.g.group)).length;
  const approvedCount = data.workplaces.filter((w) => w.approved).length;

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle sub="필요한 순간, 검증된 경력을 가진 사람과 함께." title="사업주 대시보드" />
      {data.error && <div className="notice error">{data.error}</div>}
      {data.loaded && approvedCount === 0 && (
        <div className="notice warn row">
          <span>승인된 사업장이 없어 공고를 등록할 수 없습니다.</span>
          <Link className="btn small" to="/employer/workplaces">
            사업장 등록
          </Link>
        </div>
      )}
      <div className="banner">
        <div>
          <span className="label">운영 사업장</span>
          <strong>{approvedCount}개</strong>
        </div>
        <div>
          <span className="label">모집 중인 공고</span>
          <strong>{open.length}건</strong>
        </div>
        <div>
          <span className="label">지원자</span>
          <strong>{applicants}명</strong>
        </div>
        <div>
          <span className="label">예치 중인 급여</span>
          <strong>{slotAmount(held)} SLOT</strong>
        </div>
        <button type="button" className="btn" disabled={approvedCount === 0} onClick={() => navigate("/employer/postings/new")}>
          + 새 공고 등록
        </button>
      </div>
      <Metrics
        items={[
          { label: "채용 제안", value: `${count("채용 제안")}건` },
          { label: "진행 중인 거래", value: `${count("진행 중인 거래", "완료 승인 대기")}건` },
          { label: "정산 완료", value: `${count("정산 완료")}건` },
        ]}
      />
      <div className="layout">
        <div className="stack">
          <Card title="모집 중인 공고" action={<Link className="btn small" to="/employer/jobs?tab=모집 중">전체 보기</Link>}>
            {open.length === 0 ? (
              <Empty>모집 중인 공고가 없습니다.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>공고</th>
                      <th>근무</th>
                      <th>지원자</th>
                      <th>급여</th>
                    </tr>
                  </thead>
                  <tbody>
                    {open.map(({ p }) => (
                      <tr key={p.id}>
                        <td>
                          <b>{p.title}</b>
                          <br />
                          <span className="muted small">{p.workplaceName}</span>
                        </td>
                        <td className="small">{workRange(p.workStart, p.workEnd)}</td>
                        <td>{data.applicants[p.id]?.list.length ?? 0}명</td>
                        <td className="nowrap">{slotAmount(p.wage)} SLOT</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <Card title="최근 채용·거래">
            {trades.length === 0 ? (
              <Empty>아직 채용·거래가 없습니다.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>공고</th>
                      <th>근로자</th>
                      <th>상태</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {trades.slice(0, 8).map(({ p, g }) => (
                      <tr key={p.id}>
                        <td>{p.title}</td>
                        <td>{shortAddr(p.job?.worker)}</td>
                        <td>
                          <Tag tone={g.group === "정산 완료" ? "ok" : g.group === "진행 중인 거래" ? "blue" : "warn"}>{g.state}</Tag>
                        </td>
                        <td className="right">
                          <Link className="link plain" to={`/trades/${p.chainJobId}`}>
                            상세 보기
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
        <div className="stack">
          <EmployerTodo postings={data.postings} applicants={data.applicants} />
          <TradeSummaryCard userId={user.id} />
          <GasCard />
        </div>
      </div>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
