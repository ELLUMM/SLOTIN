/** Employer data shared by the dashboard, "공고·채용·거래" and "공고 등록": workplaces, postings, applicants. */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { nowSec, timeLeft } from "../lib/format.ts";
import type { Posting, Qualification } from "../lib/jobs.ts";
import { Card } from "./ui.tsx";

export interface WorkplaceSubmission {
  id: number;
  status: string;
  name: string;
  address: string;
  workCategoryCode: number;
  createdAt: string;
  reviewedAt: string | null;
  rejectReason: string | null;
  revokeReason: string | null;
  evidence: { id: number; deletedAt: string | null }[];
}
export interface Workplace {
  id: number;
  businessNumber: string;
  status: string;
  approved: WorkplaceSubmission | null;
  pending: WorkplaceSubmission | null;
  submissions: WorkplaceSubmission[];
}
export interface Applicant {
  id: number;
  workerId: number;
  wallet: string | null;
  appliedAt: string;
  qualification: Qualification;
  offered: boolean;
}
export type ApplicantMap = Record<number, { list: Applicant[]; offeredNonApplicant: boolean }>;

export function useEmployerData() {
  const { user } = useSession();
  const [workplaces, setWorkplaces] = useState<Workplace[]>([]);
  const [postings, setPostings] = useState<Posting[]>([]);
  const [applicants, setApplicants] = useState<ApplicantMap>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  async function reload() {
    setError("");
    try {
      const [w, p] = await Promise.all([api<{ workplaces: Workplace[] }>("GET", "/workplaces"), api<{ postings: Posting[] }>("GET", "/employer/postings")]);
      setWorkplaces(w.workplaces);
      setPostings(p.postings);
      // applicants (with their current qualification and offer state) are reloaded together with the postings
      // after every action, so offer / re-offer buttons always follow the on-chain state
      const loadedApps = await Promise.all(
        p.postings.filter((x) => x.chainJobId).map(async (x) => [x.id, await api<{ applications: Applicant[]; offeredNonApplicant: boolean }>("GET", `/postings/${x.id}/applications`)] as const),
      );
      setApplicants(Object.fromEntries(loadedApps.map(([id, r]) => [id, { list: r.applications, offeredNonApplicant: r.offeredNonApplicant }])));
    } catch (e) {
      setError(`실패: ${(e as Error).message}`);
    } finally {
      setLoaded(true);
    }
  }
  useEffect(() => {
    if (user?.role === "EMPLOYER" && user.walletAddress) reload();
    else setLoaded(true);
  }, [user?.id, user?.walletAddress]); // eslint-disable-line react-hooks/exhaustive-deps
  return { workplaces, postings, applicants, loaded, error, reload };
}

export const EMPLOYER_GROUPS = ["모집 중", "지원자 검토", "채용 제안", "진행 중인 거래", "완료 승인 대기", "정산 완료", "예치 미완료", "종료"] as const;
export type EmployerGroup = (typeof EMPLOYER_GROUPS)[number];

/** Where a posting stands (display only; actions come from the chain in JobPanel). */
export function postingGroup(p: Posting, applicantCount: number, now = nowSec()): { group: EmployerGroup; state: string; deadline?: { label: string; at: number } } {
  const status = p.job?.status ?? "";
  const start = Number(p.workStart);
  const end = Number(p.workEnd);
  if (!p.chainJobId) return { group: "예치 미완료", state: "예치 미완료" };
  if (status === "FUNDED" && p.open) return applicantCount > 0 ? { group: "지원자 검토", state: "지원자 검토", deadline: { label: "채용 제안 가능 시간까지", at: start } } : { group: "모집 중", state: "모집 중", deadline: { label: "모집 마감까지", at: start } };
  if (status === "FUNDED") return { group: "종료", state: "모집 마감 · 예치 반환 가능" };
  if (status === "OFFERED") return { group: "채용 제안", state: "채용 제안", deadline: { label: "근로자 수락 기한까지", at: start } };
  if (status === "HIRED") {
    if (now < start) return { group: "진행 중인 거래", state: "채용 확정", deadline: { label: "근무 시작까지", at: start } };
    if (now < end) return { group: "진행 중인 거래", state: "근무 중", deadline: { label: "근무 종료까지", at: end } };
    return { group: "완료 승인 대기", state: "완료 승인 대기", deadline: { label: "승인 기한까지", at: end + 72 * 3600 } };
  }
  if (status === "DISPUTED") return { group: "진행 중인 거래", state: "분쟁 중" };
  if (status === "PAID") return { group: "정산 완료", state: "정산 완료" };
  return { group: "종료", state: status === "CANCELLED" || status === "REFUNDED" ? "취소·환불" : "종료" };
}

/** "지금 할 일": postings with applicants to review (earliest offer deadline) and trades awaiting completion approval. */
export function EmployerTodo({ postings, applicants }: { postings: Posting[]; applicants: ApplicantMap }) {
  const navigate = useNavigate();
  const rows = postings.map((p) => ({ p, g: postingGroup(p, applicants[p.id]?.list.length ?? 0) }));
  const review = rows.filter((r) => r.g.group === "지원자 검토").sort((a, b) => Number(a.p.workStart) - Number(b.p.workStart));
  const approval = rows.filter((r) => r.g.group === "완료 승인 대기");
  const left = review[0] ? timeLeft(review[0].p.workStart) : null;
  return (
    <Card title="지금 할 일" action={<b className="blue">{review.length + approval.length}건</b>}>
      <button type="button" className="todo first" onClick={() => navigate("/employer/jobs?tab=지원자 검토")}>
        <b className="blue">지원자 검토 {review.length}건</b>
        <h3>{review[0] ? `${review[0].p.title}${review.length > 1 ? ` 외 ${review.length - 1}건` : ""}` : "검토할 공고 없음"}</h3>
        {review[0] && (
          <span className="muted small">
            채용 제안 가능 시간까지 <b className="orange">{left ?? "마감"}</b>
          </span>
        )}
      </button>
      <button type="button" className="todo" onClick={() => navigate("/employer/jobs?tab=완료 승인 대기")}>
        <b className="orange">완료 승인 대기 {approval.length}건</b>
        <h3>{approval[0] ? `${approval[0].p.title}${approval.length > 1 ? ` 외 ${approval.length - 1}건` : ""}` : "대기 중인 거래 없음"}</h3>
      </button>
    </Card>
  );
}
