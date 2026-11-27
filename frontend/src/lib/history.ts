/**
 * Trade history API (IMPLEMENTATION_PLAN B): timelines and certificates for the parties, the worker's internal
 * SlotIn career and bidirectional statistics. Read from the chain by the backend at one fixed block per request.
 */
import { api, ApiError, getToken } from "./api.ts";

export interface PartyStats {
  hired: number;
  paidNormal: number;
  paidTimeout: number;
  disputeRaised: number;
  disputePaid: number;
  disputeRefunded: number;
  disputeOpen: number;
  cancelledMutual: number;
  inProgress: number;
}

export interface CareerJob {
  jobId: string;
  postingId: number;
  title: string;
  workplaceName: string;
  employer: string;
  workCategoryCode: number;
  wage: string;
  workStart: string;
  workEnd: string;
  completionType: string;
  workEnded: boolean;
}

export interface WorkerHistory {
  snapshot: { blockNumber: number; timestamp: string };
  wallet: string;
  stats: PartyStats;
  career: {
    recognizedTotal: number;
    byCategory: { workCategoryCode: number; count: number; latestWorkEnd: string | null; contractedSeconds: string }[];
    contractedSeconds: string;
    latestWorkEnd: string | null;
    distinctEmployers: number;
    awaitingWorkEnd: number;
    recent: CareerJob[];
    unverified: { jobId: string; completionType: string; postingId: number | null; problems: string[] }[];
  };
  unverifiedCount: number;
  detail: boolean;
}

export interface EmployerHistory {
  snapshot: { blockNumber: number; timestamp: string };
  wallet: string;
  stats: PartyStats;
  extra: { created: number; cancelledBeforeHire: number; expired: number; recruiting: number };
  unverifiedCount: number;
  recent: { jobId: string; postingId: number; title: string; termsVerified: boolean; wage: string; workStart: string; workEnd: string; workCategoryCode: number; worker: string | null; state: string }[];
  detail: boolean;
}

export interface Evidence {
  route: "DIRECT" | "FORWARDER" | "OTHER";
  forwarderCall: "execute" | "executeBatch" | null;
  submitter: string;
  requester: string | null;
  verified: boolean;
  reason: string | null;
  forwarderNonce: string | null;
  requestIndex: number | null;
  signedCall: string | null;
}

export interface TimelineEvent {
  name: string;
  jobId: string;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  actor: string;
  args: Record<string, string>;
  timestamp: string;
  evidence: Evidence;
}

interface Ref {
  name: string;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  actor: string;
}

export interface Timeline {
  snapshot: { blockNumber: number; timestamp: string };
  network: string;
  chainId: number;
  explorerTx: string | null;
  contracts: { JobEscrow: string; MockToken: string; Forwarder: string };
  job: { jobId: string; employer: string; worker: string; status: string; completionType: string; workCategoryCode: number; wage: string; workStart: string; workEnd: string; termsHash: string; offerNonce: number };
  hiredWorker: string | null;
  posting: { id: number; title: string; workplaceName: string; workLocation: string; breakMinutes: number | null; duties: string | null };
  terms: { json: string; salt: string; recomputedHash: string; onchainHash: string; integrity: { ok: boolean; problems: string[] }; accepted: { termsHash: string; offerNonce: number; matchesOnchain: boolean } | null };
  deposit: { txHash: string; amount: string | null; from: string | null; matchesWage: boolean } | null;
  payout: { txHash: string; to: string | null; amount: string | null; matchesAmount: boolean } | null;
  events: TimelineEvent[];
  offers: { nonce: number; worker: string; offered: Ref; outcome: string; closedBy: Ref | null; termsHash: string | null }[];
  cancellations: { nonce: string; requester: string; requested: Ref; outcome: string; closedBy: Ref | null }[];
  dispute: { actor: string; txHash: string; timestamp: string | null } | null;
  settlements: { nonce: string; proposer: string; outcome: string; proposed: Ref; result: string; closedBy: Ref | null }[];
  final: { status: string; completionType: string; recipient: string; amount: string; actor: string; txHash: string; timestamp: string | null } | null;
}

export const workerHistory = (userId: number) => api<{ history: WorkerHistory | null; reason?: string }>("GET", `/workers/${userId}/history`);
export const employerHistory = (userId: number) => api<{ history: EmployerHistory | null; reason?: string }>("GET", `/employers/${userId}/history`);
export const jobTimeline = (jobId: string) => api<{ timeline: Timeline }>("GET", `/jobs/${jobId}/timeline`);

/** Downloads the work trade certificate PDF (generated on request, not stored). */
export async function downloadCertificate(jobId: string): Promise<void> {
  const token = getToken();
  const res = await fetch(`/api/jobs/${jobId}/certificate.pdf`, { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
    throw new ApiError(res.status, body.error?.code ?? "HTTP_ERROR", body.error?.message ?? `HTTP ${res.status}`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `slotin-job-${jobId}-certificate.pdf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const EVENT_LABEL: Record<string, string> = {
  JobCreated: "거래 생성·급여 예치",
  WorkerOffered: "채용 제안",
  OfferWithdrawn: "채용 제안 철회",
  OfferRejected: "채용 제안 거절",
  WorkerHired: "채용 수락(확정)",
  CancellationRequested: "상호 취소 요청",
  CancellationRejected: "상호 취소 거절",
  DisputeRaised: "이의 제기",
  SettlementProposed: "정산안 제안",
  SettlementRejected: "정산안 거절",
  SettlementWithdrawn: "정산안 철회",
  JobFinalized: "거래 종료(지급·반환)",
};
export const COMPLETION: Record<string, string> = {
  NORMAL: "완료 승인 후 지급",
  TIMEOUT: "72시간 무응답 후 지급",
  DISPUTE_PAID: "분쟁 정산 후 근로자 지급",
  DISPUTE_REFUNDED: "분쟁 정산 후 사업주 반환",
  CANCELLED_BY_EMPLOYER: "채용 전 사업주 취소",
  EXPIRED: "미채용 만료",
  CANCELLED_MUTUAL: "채용 후 상호 취소",
  HIRED: "진행 중(채용 확정)",
  DISPUTED: "분쟁 중",
  RECRUITING: "모집 중",
};
export const ROUTE: Record<Evidence["route"], string> = { DIRECT: "직접 전송", FORWARDER: "가스비 대납", OTHER: "기타 경로" };
/** "12.5시간" from seconds */
export const hours = (seconds: string) => `${Math.round((Number(seconds) / 3600) * 10) / 10}시간`;
export const short = (a: string | null | undefined) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "-");
