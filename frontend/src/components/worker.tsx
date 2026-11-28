/** Worker data shared by "공고 찾기" and "내 지원·거래": postings, my judgments, my applications, career summary. */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { nowSec, timeLeft } from "../lib/format.ts";
import { JOB_STATUS, type Posting, type Qualification } from "../lib/jobs.ts";
import type { PartyStats, WorkerHistory } from "../lib/history.ts";
import { Card } from "./ui.tsx";

export interface MyApplication {
  id: number;
  appliedAt: string;
  posting: Posting;
  offeredToMe: boolean;
}

export interface CareerSummaryData {
  basis: { blockNumber: number; timestamp: string };
  wallet: string;
  external: { state: "UNAVAILABLE" | "NONE" } | { state: "ACTIVE" | "REVOKED"; tokenId: string; version: number; months: number[] };
  internal: WorkerHistory["career"];
  stats: PartyStats;
}

export function useWorkerData() {
  const { user } = useSession();
  const [postings, setPostings] = useState<Posting[]>([]);
  const [eligibility, setEligibility] = useState<Record<number, Qualification>>({});
  const [apps, setApps] = useState<MyApplication[]>([]);
  const [summary, setSummary] = useState<CareerSummaryData | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");

  async function reload() {
    setError("");
    try {
      const [p, e, a] = await Promise.all([
        api<{ postings: Posting[] }>("GET", "/postings"),
        // my judgment for every posting in one request (my SBT and SlotIn history are read once)
        api<{ eligibility: Record<number, Qualification> }>("GET", "/postings/eligibility"),
        api<{ applications: MyApplication[] }>("GET", "/applications"),
      ]);
      setPostings(p.postings);
      setEligibility(e.eligibility);
      // the terms text of jobs offered to / held by me, for the acceptance check computed in the browser
      setApps(await Promise.all(a.applications.map(async (x) => (x.offeredToMe ? { ...x, posting: (await api<{ posting: Posting }>("GET", `/postings/${x.posting.id}`)).posting } : x))));
      api<{ summary: CareerSummaryData | null }>("GET", "/career/summary").then((r) => setSummary(r.summary), () => setSummary(null));
    } catch (err) {
      setError(`실패: ${(err as Error).message}`);
    } finally {
      setLoaded(true);
    }
  }
  useEffect(() => {
    if (user?.role === "WORKER") reload();
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return { postings, eligibility, apps, summary, loaded, error, reload };
}

export const WORKER_GROUPS = ["채용 제안", "진행 중인 거래", "지원 중", "정산 완료", "종료"] as const;
export type WorkerGroup = (typeof WORKER_GROUPS)[number];

/** Payment deadline of JobEscrow: work end + 72 hours. */
const PAYMENT_WINDOW = 72 * 3600;

export interface Classified {
  group: WorkerGroup;
  state: string;
  deadline?: { label: string; at: number };
}

/** Where one of my applications stands (display only; actions always come from the chain in JobPanel). */
export function classify(a: MyApplication, now = nowSec()): Classified {
  const p = a.posting;
  const status = p.job?.status ?? "";
  const start = Number(p.workStart);
  const end = Number(p.workEnd);
  if (a.offeredToMe) {
    if (status === "OFFERED") return { group: "채용 제안", state: "채용 제안", deadline: { label: "수락 가능 시간까지", at: start } };
    if (status === "HIRED") {
      if (now < start) return { group: "진행 중인 거래", state: "채용 확정", deadline: { label: "근무 시작까지", at: start } };
      if (now < end) return { group: "진행 중인 거래", state: "근무 중", deadline: { label: "근무 종료까지", at: end } };
      return { group: "진행 중인 거래", state: "완료 승인 대기", deadline: { label: "무응답 청구 가능까지", at: end + PAYMENT_WINDOW } };
    }
    if (status === "DISPUTED") return { group: "진행 중인 거래", state: "분쟁 중" };
    if (status === "PAID") return { group: "정산 완료", state: "정산 완료" };
    return { group: "종료", state: JOB_STATUS[status] ?? "종료" };
  }
  if (p.open) return { group: "지원 중", state: "지원 중" };
  return { group: "종료", state: "미채용·마감" };
}

/** A credential issuance prepared by the admin and waiting for my consent (state PREPARED). */
export interface PendingConsent {
  id: number;
  kind: string;
  targetVersion: number;
  deadline: string;
}

/** My issuance waiting for consent, or null (GET /credentials/issuances; failures show nothing). */
export function usePendingConsent(): PendingConsent | null {
  const { user } = useSession();
  const [consent, setConsent] = useState<PendingConsent | null>(null);
  useEffect(() => {
    if (user?.role !== "WORKER") return;
    api<{ issuances: (PendingConsent & { state: string })[] }>("GET", "/credentials/issuances").then(
      (r) => setConsent(r.issuances.find((i) => i.state === "PREPARED") ?? null),
      () => setConsent(null),
    );
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return consent;
}

/**
 * "지금 할 일": pending hiring offers, the first one's title and its remaining acceptance time; on 공고 찾기 also
 * the credential issuance waiting for my consent (shown only while one is PREPARED, gone once I consented).
 */
export function WorkerTodo({ apps, consent = null }: { apps: MyApplication[]; consent?: PendingConsent | null }) {
  const navigate = useNavigate();
  const offers = apps
    .map((a) => ({ a, c: classify(a) }))
    .filter((x) => x.c.group === "채용 제안")
    .sort((x, y) => (x.c.deadline?.at ?? 0) - (y.c.deadline?.at ?? 0));
  const first = offers[0];
  const left = first?.c.deadline ? timeLeft(first.c.deadline.at) : null;
  const consentLeft = consent ? timeLeft(consent.deadline) : null;
  return (
    <Card title="지금 할 일" action={<b className="blue">{offers.length + (consent ? 1 : 0)}건</b>}>
      {consent && (
        <div className="inner">
          <b className="blue">경력증명 발급 동의</b>
          <h3>
            {consent.kind === "ISSUE" ? "최초 발급" : "갱신"} 버전 {consent.targetVersion}
          </h3>
          <div className="row">
            <span className="muted small">동의 기한까지</span>
            <b className="orange">{consentLeft ?? "마감"}</b>
          </div>
          <button type="button" className="btn primary wide" onClick={() => navigate(`/career?consent=${consent.id}`)}>
            발급 내용 확인
          </button>
        </div>
      )}
      <div className={consent ? "inner gap-top" : "inner"}>
        <b className="blue">채용 제안</b>
        <h3>{first ? `${first.a.posting.title}${offers.length > 1 ? ` 외 ${offers.length - 1}건` : ""}` : "대기 중인 제안 없음"}</h3>
        {first && (
          <>
            <div className="row">
              <span className="muted small">수락 가능 시간까지</span>
              <b className="orange">{left ?? "마감"}</b>
            </div>
            <button type="button" className="btn primary wide" onClick={() => navigate("/trades?tab=채용 제안")}>
              내 지원·거래로 이동
            </button>
          </>
        )}
      </div>
    </Card>
  );
}
