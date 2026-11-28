/**
 * Display mapping of the career credential (pure; tested in backend/test/career-status.test.ts).
 *
 * Two things are kept apart:
 *  - the current SBT (ACTIVE / REVOKED / NONE, read from the chain): only an ACTIVE credential has months
 *    that count as the worker's valid career; a REVOKED one shows "no valid credential" (its history stays in
 *    the application / issuance list and in the career wallet as reference).
 *  - the progress of the current application: the latest non-cancelled application and the issuances linked
 *    to it (applicationId). An earlier cycle's review, consent or issuance never colours the steps of a newer
 *    application, and a finished cycle followed by a revocation starts over at "경력 신청".
 * No policy lives here: eligibility, months and revocation are decided by the backend and the contract.
 */

export type CredentialStatus = "NONE" | "ACTIVE" | "REVOKED";

/** `/career/summary` external part (SBT summary). */
export type ExternalCredential = { state: "UNAVAILABLE" | "NONE" } | { state: "ACTIVE" | "REVOKED"; tokenId: string; version: number; months: number[] };

/** Months per category that count as a valid career now: only an ACTIVE credential's, otherwise null. */
export function validMonths(ext: ExternalCredential | null | undefined): number[] | null {
  return ext?.state === "ACTIVE" ? ext.months : null;
}

/** Credential months of an applicant judgment, as shown to the employer (a revoked credential has none). */
export function credentialMonthsText(q: { base: { credential: string | null }; external: { value: number | null } }): string {
  if (q.base.credential === "REVOKED") return "철회됨";
  if (q.base.credential === "NONE") return "없음";
  return q.external.value === null ? "?개월" : `${q.external.value}개월`;
}

/** Label of the apply button: first application, update of a valid credential, or a new one after revocation. */
export function applyLabel(sbt: CredentialStatus | null | undefined): string {
  return sbt === "ACTIVE" ? "경력 갱신 신청" : sbt === "REVOKED" ? "경력증명 재신청" : "경력 신청";
}

export interface ProgressApplication {
  id: number;
  status: string; // PENDING | APPROVED | REJECTED | CANCELLED
  createdAt: string;
}
export interface ProgressIssuance {
  id: number;
  applicationId: number;
  state: string; // PREPARED | CONSENTED | SUBMITTED | CONFIRMED | STALE | EXPIRED
}
export type StepState = "done" | "now" | "wait";
export interface ProgressStep {
  label: string;
  state: StepState;
  text: string;
}
export interface ProgressInput {
  /** OK: registered and present in this browser; MISSING: registered elsewhere; MISMATCH: other key here; NONE */
  key: "OK" | "MISSING" | "MISMATCH" | "NONE";
  applications: readonly ProgressApplication[];
  issuances: readonly ProgressIssuance[];
  /** current SBT; null while loading */
  sbt: { status: CredentialStatus; version: number } | null;
  /** date formatter for the application date */
  date: (iso: string) => string;
}

const APPLICATION_TEXT: Record<string, string> = { PENDING: "심사 대기", APPROVED: "심사 승인", REJECTED: "반려" };
const ISSUANCE_TEXT: Record<string, string> = {
  PREPARED: "동의 필요",
  CONSENTED: "동의 완료",
  SUBMITTED: "트랜잭션 확인 중",
  CONFIRMED: "온체인 반영 완료",
  STALE: "무효 · 관리자 재준비 대기",
  EXPIRED: "만료 · 관리자 재준비 대기",
};

/**
 * The application whose progress is shown, with its latest linked issuance; null when there is none or when
 * its cycle finished (issuance CONFIRMED) and the credential is no longer ACTIVE (revoked afterwards).
 */
export function currentCycle(input: Pick<ProgressInput, "applications" | "issuances" | "sbt">) {
  const app = [...input.applications].filter((a) => a.status !== "CANCELLED").sort((a, b) => a.id - b.id).at(-1);
  if (app === undefined) return null;
  const issuance = [...input.issuances].filter((i) => i.applicationId === app.id).sort((a, b) => a.id - b.id).at(-1) ?? null;
  const finished = issuance?.state === "CONFIRMED";
  if (finished && input.sbt !== null && input.sbt.status !== "ACTIVE") return null; // revoked after this cycle
  return { app, issuance, finished };
}

/** The five progress steps; a step is "done" only if every step before it is done. */
export function careerProgress(input: ProgressInput): ProgressStep[] {
  const keyOk = input.key === "OK";
  const keyStep: ProgressStep = {
    label: "암호화 키 등록",
    state: keyOk ? "done" : "now",
    text: keyOk ? "완료" : input.key === "MISSING" ? "이 브라우저에 키 없음" : input.key === "MISMATCH" ? "키 불일치" : "등록 필요",
  };
  const cycle = currentCycle(input);
  const revoked = input.sbt?.status === "REVOKED";

  let apply: ProgressStep;
  let review: ProgressStep;
  let consent: ProgressStep;
  let issued: ProgressStep;
  if (cycle === null) {
    apply = { label: "경력 신청", state: keyOk ? "now" : "wait", text: revoked ? "재신청 필요" : "대기" };
    review = { label: "관리자 심사", state: "wait", text: "대기" };
    consent = { label: "발급 동의", state: "wait", text: "대기" };
    issued = { label: "발급 완료", state: "wait", text: revoked ? `철회됨 · 버전 ${input.sbt!.version}` : "대기" };
  } else {
    const { app, issuance, finished } = cycle;
    apply = { label: "경력 신청", state: "done", text: input.date(app.createdAt) };
    const approved = app.status === "APPROVED";
    review = { label: "관리자 심사", state: approved ? "done" : "now", text: APPLICATION_TEXT[app.status] ?? app.status };
    const consented = approved && (issuance?.state === "CONSENTED" || issuance?.state === "SUBMITTED" || finished);
    consent = {
      label: "발급 동의",
      state: consented ? "done" : approved && issuance?.state === "PREPARED" ? "now" : "wait",
      text: approved && issuance ? (ISSUANCE_TEXT[issuance.state] ?? issuance.state) : approved ? "발급 준비 대기" : "대기",
    };
    const live = finished && input.sbt?.status === "ACTIVE";
    issued = {
      label: "발급 완료",
      state: live ? "done" : consented && issuance?.state === "SUBMITTED" ? "now" : "wait",
      text: live ? `유효 · 버전 ${input.sbt!.version}` : consented && issuance?.state === "SUBMITTED" ? "트랜잭션 확인 중" : "대기",
    };
  }
  // ordering guard for the application steps: nothing after a step that is not done may show as done.
  // The key step is per browser (a key restored elsewhere) and does not undo a finished application.
  let blocked = false;
  const flow = [apply, review, consent, issued].map((s) => {
    if (blocked && s.state === "done") return { ...s, state: "wait" as const };
    if (s.state !== "done") blocked = true;
    return s;
  });
  return [keyStep, ...flow];
}
