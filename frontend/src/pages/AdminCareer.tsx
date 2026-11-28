/**
 * Admin "경력 심사·발급" (DECISIONS.md §15.2-15.7): review applications (evidence PDF, manual career entry,
 * approve / reject), prepare issuances, send issue / update with the admin's MetaMask (sendTx) and report the
 * hash. Revocations are in "SBT 관리".
 */
import { Interface } from "ethers";
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { Card, Empty, Metrics, PageTitle, Tag, type Tone, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, ApiError, appConfig, downloadBlobUrl } from "../lib/api.ts";
import { koreanApiMessage } from "../lib/api-errors.ts";
import { CAREER_ABI } from "../lib/career-chain.ts";
import { dateTime } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";
import { sendTx } from "../lib/tx.ts";
import { connectLinkedWallet } from "../lib/wallet.ts";

export const careerIface = new Interface(CAREER_ABI);

interface Item {
  workplaceName: string;
  businessNumber: string;
  workCategoryCode: number;
  jobTitle: string;
  verifiedMonths: string;
  /** where an automatically filled category came from (cleared when the admin picks one) */
  auto?: CategorySource;
}
type CategorySource = "LLM" | "UNDETERMINED" | "NOT_SENT" | "UNCLASSIFIED";
/** POST /admin/career-applications/:id/extract (read only on the server) */
interface CareerDraft {
  subjectName: string | null;
  careers: { workplaceName: string; businessNumber: string | null; workCategoryCode: number | null; verifiedMonths: string[]; categorySource: CategorySource }[];
  classification: { status: string; model: string | null; sent: number; notSent: number };
  warnings: { code: string; count: number }[];
}
const CATEGORY_HINT: Record<CategorySource, string> = {
  LLM: "자동 분류(LLM) · 확인 후 저장",
  UNDETERMINED: "사업장명으로 업종을 판단할 수 없음 · 직접 선택",
  NOT_SENT: "개인정보 의심으로 외부 분류에서 제외 · 직접 선택",
  UNCLASSIFIED: "자동 분류되지 않음 · 직접 선택",
};
const CLASSIFICATION_NOTE: Record<string, string> = {
  DISABLED: "업종 자동 분류가 꺼져 있습니다(API 키 없음).",
  QUOTA_EXCEEDED: "LLM 무료 사용량을 초과해 업종을 분류하지 못했습니다.",
  FAILED: "LLM 호출에 실패해 업종을 분류하지 못했습니다.",
  TIMEOUT: "LLM 응답 시간이 초과되어 업종을 분류하지 못했습니다.",
  INVALID_RESPONSE: "LLM 응답이 올바르지 않아 업종을 분류하지 못했습니다.",
};
const WARNING_NOTE: Record<string, string> = {
  UNASSIGNED_ROWS: "사업장 또는 연월을 확인할 수 없어 반영하지 않은 행",
  MONTH_EXCLUDED: "형식이 맞지 않거나 미래인 연월",
  INVALID_BUSINESS_NUMBER: "유효하지 않아 비워 둔 사업자등록번호",
  AMBIGUOUS_WORKPLACE: "이름은 같지만 다른 사업장으로 남겨 둔 경우",
  NAME_VARIANTS: "같은 번호에 사업장명이 여러 개인 사업장",
  TOO_MANY_WORKPLACES: "개수 제한(100)을 넘어 제외한 사업장",
  TOO_MANY_MONTHS: "연월 수 제한을 넘은 사업장",
  ROW_COUNT_MISMATCH: "문서에 적힌 이력 수와 읽은 행 수의 차이",
};
interface Application {
  id: number;
  workerId: number;
  status: string;
  subjectName: string | null;
  items: { workplaceName: string; businessNumber: string | null; workCategoryCode: number; jobTitle: string | null; verifiedMonths: string[] }[];
  evidence: { id: number; deletedAt: string | null }[];
  createdAt: string;
  worker?: { id: number; email: string; walletAddress: string | null };
}
interface Issuance {
  id: number;
  applicationId: number;
  state: string;
  kind: string;
  targetVersion: number;
  note: string | null;
  txHash: string | null;
  createdAt: string;
  tx: { function: "issue" | "update"; owner: string; tokenId: string | null; expectedVersion: number; jsonHash: string; jsonCid: string; months: string; deadline: string; signature: string } | null;
}

export const APPLICATION_LABEL: Record<string, string> = { PENDING: "심사 대기", APPROVED: "심사 승인", REJECTED: "반려", CANCELLED: "신청 취소" };
export const ISSUANCE_LABEL: Record<string, string> = {
  PREPARED: "근로자 동의 대기",
  CONSENTED: "동의 완료 · 발급 전송 필요",
  SUBMITTED: "트랜잭션 확인 중",
  CONFIRMED: "온체인 반영 완료",
  STALE: "무효 (온체인 버전 변경)",
  EXPIRED: "만료 (동의 기한 경과)",
};
const ISSUANCE_TONE: Record<string, Tone> = { PREPARED: "warn", CONSENTED: "warn", SUBMITTED: "blue", CONFIRMED: "ok", STALE: "gray", EXPIRED: "gray" };
const TABS: [string, string][] = [
  ["PENDING", "심사 대기"],
  ["APPROVED", "승인"],
  ["REJECTED", "반려"],
  ["CANCELLED", "취소"],
];

// no default work category: the admin must choose it (a default once put convenience-store months under 카페)
const emptyItem = (): Item => ({ workplaceName: "", businessNumber: "", workCategoryCode: 0, jobTitle: "", verifiedMonths: "" });

/** Preview of the recognised months per category (same rule as the issuance: distinct workplace + category + month). */
function previewMonths(items: Item[]): number[] {
  const sets = CATEGORY.map(() => new Set<string>());
  for (const i of items) {
    if (i.workCategoryCode < 1 || i.workCategoryCode > 5) continue;
    const place = i.businessNumber.replace(/\D/g, "") || `name:${i.workplaceName.trim().normalize("NFC")}`;
    for (const m of i.verifiedMonths.split(",").map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}$/.test(x))) sets[i.workCategoryCode - 1].add(`${place}|${m}`);
  }
  return sets.map((x) => x.size);
}

export function AdminCareer() {
  const { user } = useSession();
  const [msg, setMsg, say] = useMessage();
  const [status, setStatus] = useState("PENDING");
  const [apps, setApps] = useState<Application[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [current, setCurrent] = useState<Application | null>(null);
  const [subjectName, setSubjectName] = useState("");
  const [items, setItems] = useState<Item[]>([emptyItem()]);
  const [cross, setCross] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [issuances, setIssuances] = useState<Issuance[]>([]);
  const [activeHolders, setActiveHolders] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  /** why preparing the issuance of an approved application failed (this page session only) */
  const [prepError, setPrepError] = useState<Record<number, string>>({});

  async function refresh() {
    const list = (await api<{ applications: Application[] }>("GET", `/admin/career-applications?status=${status}`)).applications;
    setApps(list);
    setPendingCount(status === "PENDING" ? list.length : (await api<{ applications: Application[] }>("GET", "/admin/career-applications?status=PENDING")).applications.length);
    setIssuances((await api<{ issuances: Issuance[] }>("GET", "/admin/credentials/issuances?state=ALL")).issuances);
    api<{ holders: { status: string }[] }>("GET", "/admin/credentials/holders").then((r) => setActiveHolders(r.holders.filter((h) => h.status === "ACTIVE").length), () => {});
  }
  useEffect(() => {
    setCurrent(null);
    refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;

  const act = (p: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    return say(p(), ok).finally(() => setBusy(false));
  };
  const select = async (id: number) => {
    const a = (await api<{ application: Application }>("GET", `/admin/career-applications/${id}`)).application;
    setCurrent(a);
    setSubjectName(a.subjectName ?? "");
    setRejectReason("");
    setCross(false);
    setItems(a.items.length ? a.items.map((i) => ({ workplaceName: i.workplaceName, businessNumber: i.businessNumber ?? "", workCategoryCode: i.workCategoryCode, jobTitle: i.jobTitle ?? "", verifiedMonths: i.verifiedMonths.join(",") })) : [emptyItem()]);
  };
  const itemsBody = () => {
    if (subjectName.trim() === "") throw new Error("증빙에 기재된 성명을 입력하세요");
    if (items.some((i) => i.workCategoryCode < 1)) throw new Error("모든 경력의 업종을 선택하세요");
    if (items.some((i) => i.workplaceName.trim() === "" || i.verifiedMonths.trim() === "")) throw new Error("모든 경력의 사업장명과 근로 연월을 입력하세요");
    return {
      subjectName,
      confirmCrossCategory: cross || undefined,
      items: items.map((i) => ({
        workplaceName: i.workplaceName,
        ...(i.businessNumber ? { businessNumber: i.businessNumber } : {}),
        workCategoryCode: i.workCategoryCode,
        ...(i.jobTitle ? { jobTitle: i.jobTitle } : {}),
        verifiedMonths: i.verifiedMonths.split(",").map((m) => m.trim()).filter(Boolean),
      })),
    };
  };
  const setItem = (k: number, patch: Partial<Item>) => setItems(items.map((x, j) => (j === k ? { ...x, ...patch } : x)));
  /** fills the form from the evidence PDF (server: read only); the admin reviews and saves explicitly */
  const extract = () =>
    current &&
    act(async () => {
      const filled = subjectName.trim() !== "" || items.some((i) => i.workplaceName.trim() !== "" || i.businessNumber.trim() !== "" || i.jobTitle.trim() !== "" || i.verifiedMonths.trim() !== "" || i.workCategoryCode > 0);
      if (filled && !confirm("입력한 성명과 경력 항목을 자동 추출 결과로 바꿉니다. 계속할까요?")) return;
      const { draft } = await api<{ draft: CareerDraft }>("POST", `/admin/career-applications/${current.id}/extract`, {});
      setSubjectName(draft.subjectName ?? "");
      setItems(
        draft.careers.length === 0
          ? [emptyItem()]
          : draft.careers.map((c) => ({
              workplaceName: c.workplaceName,
              businessNumber: c.businessNumber ?? "",
              workCategoryCode: c.workCategoryCode ?? 0,
              jobTitle: "",
              verifiedMonths: c.verifiedMonths.join(", "),
              auto: c.categorySource,
            })),
      );
      setCross(false);
      const pick = draft.careers.filter((c) => c.workCategoryCode === null).length;
      const notes = [
        `사업장 ${draft.careers.length}곳을 추출했습니다${draft.careers.length > 0 ? ` (업종 자동 분류 ${draft.careers.length - pick}곳, 직접 선택 필요 ${pick}곳)` : ""}.`,
        CLASSIFICATION_NOTE[draft.classification.status] ?? "",
        ...draft.warnings.map((w) => `${WARNING_NOTE[w.code] ?? w.code} ${w.count}건`),
        "원본 PDF와 비교해 확인한 뒤 저장하세요.",
      ].filter(Boolean);
      setMsg(notes.join(" "));
    });
  const save = () =>
    current &&
    act(async () => {
      await api("PUT", `/admin/career-applications/${current.id}/items`, itemsBody());
      await select(current.id);
    }, "저장했습니다.");
  /** approval always saves what is on screen first (approving unsaved input failed before) */
  const approve = () =>
    current &&
    act(async () => {
      const m = previewMonths(items);
      if (!confirm(`이 내용으로 저장 후 승인합니다.\n업종별 인정 개월 수: ${m.map((x, i) => `${CATEGORY[i]} ${x}`).join(" / ")}`)) return;
      await api("PUT", `/admin/career-applications/${current.id}/items`, itemsBody());
      // the approval also prepares the issuance; a failed preparation keeps the approval
      const r = await api<{ preparation?: { prepared: true } | { prepared: false; code: string; message: string } }>("POST", `/admin/career-applications/${current.id}/approve`, {});
      await refresh();
      if (r.preparation === undefined) {
        // the approval succeeded but the server did not report a preparation (e.g. a backend started before this change)
        await select(current.id);
        setMsg('승인했습니다. 서버가 발급 준비 결과를 알려 주지 않았습니다. "다시 준비"를 누르세요.');
      } else if (r.preparation.prepared) {
        setPrepError(({ [current.id]: _, ...rest }) => rest);
        setCurrent(null);
        setMsg("저장 후 승인하고 발급을 준비했습니다 (근로자 동의 대기).");
      } else {
        const reason = koreanApiMessage(r.preparation.code, r.preparation.message);
        setPrepError((e) => ({ ...e, [current.id]: reason }));
        await select(current.id);
        setMsg(`승인했지만 발급 준비에 실패했습니다: ${reason} 원인을 해결한 뒤 "다시 준비"를 누르세요.`);
      }
    });
  /** retry of the preparation for an approved application (POST /admin/credentials/issuances) */
  const prepare = (appId: number) =>
    act(async () => {
      try {
        await api("POST", "/admin/credentials/issuances", { applicationId: appId });
      } catch (e) {
        if (e instanceof ApiError) setPrepError((x) => ({ ...x, [appId]: e.message }));
        throw e;
      }
      setPrepError(({ [appId]: _, ...rest }) => rest);
      setCurrent(null);
      await refresh();
    }, "발급을 준비했습니다 (근로자 동의 대기).");
  const post = (path: string, body: unknown, ok: string) =>
    act(async () => {
      await api("POST", path, body);
      setCurrent(null);
      await refresh();
    }, ok);

  /** issue / update with the admin's MetaMask, then report the hash (the backend only reads the chain). */
  const send = (i: Issuance) =>
    act(async () => {
      const cfg = await appConfig();
      const signer = await connectLinkedWallet(user.walletAddress ?? "", cfg.chainId);
      const t = i.tx!;
      const data =
        t.function === "issue"
          ? careerIface.encodeFunctionData("issue", [t.owner, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature])
          : careerIface.encodeFunctionData("update", [t.tokenId, t.expectedVersion, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature]);
      const r = await sendTx(signer, { to: cfg.careerSBT!.address, data, label: t.function === "issue" ? "경력증명 발급" : "경력증명 갱신", expectedFrom: user.walletAddress });
      await api("POST", `/admin/credentials/issuances/${i.id}/submitted`, { txHash: r.hash });
      await refresh();
    }, "트랜잭션을 보내고 보고했습니다.");

  const preview = previewMonths(items);
  const issuanceOf = (appId: number) => issuances.filter((i) => i.applicationId === appId).at(-1);

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <PageTitle title="경력 심사·발급" />
      <Metrics
        items={[
          { label: "심사 대기", value: pendingCount },
          { label: "근로자 동의 대기", value: issuances.filter((i) => i.state === "PREPARED").length },
          { label: "발급 전송 필요", value: issuances.filter((i) => i.state === "CONSENTED").length, warn: issuances.some((i) => i.state === "CONSENTED") },
          { label: "유효 경력증명", value: activeHolders ?? "-" },
        ]}
      />
      <div className="split">
        <div className="card pad-0">
          <div className="tabs" role="tablist" aria-label="신청 상태">
            {TABS.map(([v, l]) => (
              <button key={v} type="button" role="tab" aria-selected={status === v} className={status === v ? "on" : ""} onClick={() => setStatus(v)}>
                {l}
                {v === status ? ` ${apps.length}` : ""}
              </button>
            ))}
          </div>
          {apps.length === 0 && <Empty>해당 상태의 신청이 없습니다.</Empty>}
          {apps.map((a) => {
            const iss = issuanceOf(a.id);
            return (
              <button key={a.id} type="button" className={`list-item ${current?.id === a.id ? "on" : ""}`} aria-current={current?.id === a.id} onClick={() => say(select(a.id))}>
                <span className="t">{a.worker?.email ?? `근로자 #${a.workerId}`}</span>
                <span className="s">
                  신청 #{a.id} · 증빙 {a.evidence.length}건 · {dateTime(a.createdAt)}
                  {iss ? ` · ${ISSUANCE_LABEL[iss.state] ?? iss.state}` : a.status === "APPROVED" ? " · 발급 준비 전" : ""}
                </span>
              </button>
            );
          })}
        </div>

        <Card>
          {current === null ? (
            <Empty>신청을 선택하세요.</Empty>
          ) : (
            <div className="stack">
              <div className="row">
                <h2>
                  {current.worker?.email ?? `근로자 #${current.workerId}`} · 신청 #{current.id}
                </h2>
                <div className="actions">
                  <Tag tone={current.status === "PENDING" ? "warn" : current.status === "APPROVED" ? "ok" : "gray"}>{APPLICATION_LABEL[current.status] ?? current.status}</Tag>
                  {current.evidence.map((f) => (
                    <button key={f.id} type="button" className="btn small" disabled={f.deletedAt !== null} onClick={() => say(downloadBlobUrl(`/files/${f.id}`).then((u) => window.open(u, "_blank")))}>
                      증빙 PDF {f.deletedAt ? "(삭제됨)" : "열기"}
                    </button>
                  ))}
                </div>
              </div>
              {current.status === "APPROVED" &&
                (() => {
                  const iss = issuanceOf(current.id);
                  // no issuance yet (failed or interrupted preparation) or an expired / stale one: prepare again
                  const retry = iss === undefined || iss.state === "EXPIRED" || iss.state === "STALE";
                  const failed = prepError[current.id];
                  return (
                    <div className="inner row">
                      <span className={failed ? "fail" : undefined}>
                        {failed ? `발급 준비 실패: ${failed}` : iss ? `발급 상태: ${ISSUANCE_LABEL[iss.state] ?? iss.state}` : "승인됐지만 발급 준비가 완료되지 않았습니다."}
                      </span>
                      {retry && (
                        <button type="button" className="btn primary small" disabled={busy} onClick={() => prepare(current.id)}>
                          다시 준비
                        </button>
                      )}
                    </div>
                  );
                })()}
              <label className="field">
                성명 (증빙 기재)
                <input value={subjectName} disabled={current.status !== "PENDING"} onChange={(e) => setSubjectName(e.target.value)} />
              </label>
              <div className="row">
                <h3>경력 항목</h3>
                {current.status === "PENDING" && (
                  <button type="button" className="btn small" disabled={busy || current.evidence.every((f) => f.deletedAt !== null)} onClick={extract}>
                    자동 경력 추출 (LLM)
                  </button>
                )}
              </div>
              {items.map((it, k) => (
                <div key={k} className="soft">
                  <div className="grid2">
                    <label className="field">
                      사업장명
                      <input value={it.workplaceName} disabled={current.status !== "PENDING"} onChange={(e) => setItem(k, { workplaceName: e.target.value })} />
                    </label>
                    <label className="field">
                      사업자등록번호 (선택)
                      <input value={it.businessNumber} placeholder="000-00-00000" disabled={current.status !== "PENDING"} onChange={(e) => setItem(k, { businessNumber: e.target.value })} />
                    </label>
                    <label className="field">
                      업종
                      <select value={it.workCategoryCode} disabled={current.status !== "PENDING"} onChange={(e) => setItem(k, { workCategoryCode: Number(e.target.value), auto: undefined })}>
                        <option value={0}>업종 선택</option>
                        {CATEGORY.map((c, j) => (
                          <option key={j} value={j + 1}>
                            {c}
                          </option>
                        ))}
                      </select>
                      {it.auto && <span className={`hint ${it.auto === "LLM" ? "" : "orange"}`}>{CATEGORY_HINT[it.auto]}</span>}
                    </label>
                    <label className="field">
                      직무 (선택)
                      <input value={it.jobTitle} disabled={current.status !== "PENDING"} onChange={(e) => setItem(k, { jobTitle: e.target.value })} />
                    </label>
                  </div>
                  <label className="field">
                    근로 기록이 있는 달
                    <input value={it.verifiedMonths} placeholder="2025-03, 2025-04" disabled={current.status !== "PENDING"} onChange={(e) => setItem(k, { verifiedMonths: e.target.value })} />
                    <span className="hint">YYYY-MM, 쉼표로 구분</span>
                  </label>
                  {current.status === "PENDING" && items.length > 1 && (
                    <button type="button" className="link plain small" onClick={() => setItems(items.filter((_, j) => j !== k))}>
                      항목 삭제
                    </button>
                  )}
                </div>
              ))}
              {current.status === "PENDING" && (
                <>
                  <div>
                    <button type="button" className="btn small" onClick={() => setItems([...items, emptyItem()])}>
                      항목 추가
                    </button>
                  </div>
                  <label className="check">
                    <input type="checkbox" checked={cross} onChange={(e) => setCross(e.target.checked)} />
                    같은 사업장·같은 달의 다른 업종 근무를 증빙으로 확인함
                  </label>
                </>
              )}
              <div className="soft">
                <span className="muted small">업종별 인정 개월 (사업장·업종·연월 중복 제거) </span>
                <br />
                {preview.map((m, i) => (
                  <span key={i}>
                    {CATEGORY[i]} <b>{m}개월</b>
                    {i < 4 ? " · " : ""}
                  </span>
                ))}
              </div>
              {current.status === "PENDING" && (
                <>
                  <label className="field">
                    반려 사유
                    <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
                  </label>
                  <div className="actions right">
                    <button type="button" className="btn danger" disabled={busy} onClick={() => post(`/admin/career-applications/${current.id}/reject`, { reason: rejectReason }, "반려했습니다 (임시 자료 삭제).")}>
                      반려
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={save}>
                      저장
                    </button>
                    <button type="button" className="btn primary" disabled={busy} onClick={approve}>
                      저장 후 승인
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </Card>
      </div>

      <Card title="경력증명(SBT) 발급" className="gap-top">
        {issuances.length === 0 ? (
          <Empty>발급 내역이 없습니다.</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>발급</th>
                  <th>구분</th>
                  <th>준비일</th>
                  <th>상태</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {[...issuances].reverse().map((i) => (
                  <tr key={i.id}>
                    <td>
                      발급 #{i.id} · 신청 #{i.applicationId}
                    </td>
                    <td>
                      {i.kind === "ISSUE" ? "최초 발급" : "갱신·재활성화"} v{i.targetVersion}
                    </td>
                    <td>{dateTime(i.createdAt)}</td>
                    <td>
                      <Tag tone={ISSUANCE_TONE[i.state] ?? "gray"}>{ISSUANCE_LABEL[i.state] ?? i.state}</Tag>
                      {i.note && <span className="muted small"> {i.note}</span>}
                    </td>
                    <td className="right">
                      <div className="actions">
                        {i.state === "CONSENTED" && i.tx && (
                          <button type="button" className="btn small dark" disabled={busy} onClick={() => send(i)}>
                            {i.tx.function === "issue" ? "발급" : "갱신"} (MetaMask)
                          </button>
                        )}
                        {["SUBMITTED", "CONSENTED", "PREPARED"].includes(i.state) && (
                          <button type="button" className="btn small" disabled={busy} onClick={() => act(() => api("POST", `/admin/credentials/issuances/${i.id}/reconcile`).then(refresh))}>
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
      </Card>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
