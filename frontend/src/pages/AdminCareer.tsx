/**
 * Admin career screens (DECISIONS.md §15.2-15.7, §15.14): review applications (evidence PDF, manual career
 * entry, approve / reject), prepare issuances, send issue / update with the admin's MetaMask (sendTx) and
 * report the hash, and revoke with an off-chain reason (code + details, never on-chain).
 */
import { Interface } from "ethers";
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { api, appConfig, downloadBlobUrl } from "../lib/api.ts";
import { CAREER_ABI } from "../lib/career-chain.ts";
import { sendTx } from "../lib/tx.ts";
import { connectLinkedWallet } from "../lib/wallet.ts";
import { WalletBanner } from "../components/WalletBanner.tsx";

const iface = new Interface(CAREER_ABI);
const REASONS = [
  ["ISSUANCE_ERROR", "발급 오류 (SlotIn 측 입력·처리 오류, 증빙 자체는 정상)"],
  ["INVALID_EVIDENCE", "증빙 부적합 (허위·위조·확인 불가·본인 아님)"],
  ["OTHER", "기타 (상세 사유에 기재)"],
] as const;

interface Item {
  workplaceName: string;
  businessNumber: string;
  workCategoryCode: number;
  jobTitle: string;
  verifiedMonths: string;
}
interface Application {
  id: number;
  workerId: number;
  status: string;
  subjectName: string | null;
  items: { workplaceName: string; businessNumber: string | null; workCategoryCode: number; jobTitle: string | null; verifiedMonths: string[] }[];
  evidence: { id: number; deletedAt: string | null }[];
  createdAt: string;
}
interface Issuance {
  id: number;
  applicationId: number;
  state: string;
  kind: string;
  targetVersion: number;
  note: string | null;
  txHash: string | null;
  tx: { function: "issue" | "update"; owner: string; tokenId: string | null; expectedVersion: number; jsonHash: string; jsonCid: string; months: string; deadline: string; signature: string } | null;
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

export const APPLICATION_LABEL: Record<string, string> = { PENDING: "심사 대기", APPROVED: "심사 승인", REJECTED: "반려", CANCELLED: "신청 취소" };
export const ISSUANCE_LABEL: Record<string, string> = {
  PREPARED: "근로자 동의 대기",
  CONSENTED: "동의 완료 · 관리자 트랜잭션 대기",
  SUBMITTED: "트랜잭션 확인 중",
  CONFIRMED: "온체인 반영 완료",
  STALE: "무효 (온체인 버전 변경)",
  EXPIRED: "만료 (동의 기한 경과)",
};
const REVOCATION_LABEL: Record<string, string> = { PREPARED: "사유 기록 · 트랜잭션 대기", SUBMITTED: "트랜잭션 확인 중", CONFIRMED: "철회 완료", STALE: "무효 (버전 변경)", CANCELLED: "취소" };

// no default work category: the admin must choose it (a default once put convenience-store months under 카페)
const emptyItem = (): Item => ({ workplaceName: "", businessNumber: "", workCategoryCode: 0, jobTitle: "", verifiedMonths: "" });
const CATEGORY_NAMES = ["카페", "음식점", "편의점", "일반 소매", "기타"];

/** Preview of the recognised months per category (same rule as the issuance: distinct workplace + category + month). */
function previewMonths(items: Item[]): number[] {
  const sets = CATEGORY_NAMES.map(() => new Set<string>());
  for (const i of items) {
    if (i.workCategoryCode < 1 || i.workCategoryCode > 5) continue;
    const place = i.businessNumber.replace(/\D/g, "") || `name:${i.workplaceName.trim().normalize("NFC")}`;
    for (const m of i.verifiedMonths.split(",").map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}$/.test(x))) sets[i.workCategoryCode - 1].add(`${place}|${m}`);
  }
  return sets.map((x) => x.size);
}

export function AdminCareer() {
  const { user } = useSession();
  const [msg, setMsg] = useState("");
  const [status, setStatus] = useState("PENDING");
  const [apps, setApps] = useState<Application[]>([]);
  const [current, setCurrent] = useState<Application | null>(null);
  const [subjectName, setSubjectName] = useState("");
  const [items, setItems] = useState<Item[]>([emptyItem()]);
  const [cross, setCross] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [issuances, setIssuances] = useState<Issuance[]>([]);
  const [revocations, setRevocations] = useState<Revocation[]>([]);
  const [rev, setRev] = useState({ workerId: "", reasonCode: "INVALID_EVIDENCE", reasonDetail: "" });
  const [holders, setHolders] = useState<{ workerId: number; email: string; wallet: string; tokenId: string | null; status: string; version: number }[]>([]);

  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));
  async function refresh() {
    setApps((await api<{ applications: Application[] }>("GET", `/admin/career-applications?status=${status}`)).applications);
    setIssuances((await api<{ issuances: Issuance[] }>("GET", "/admin/credentials/issuances?state=ALL")).issuances);
    setRevocations((await api<{ revocations: Revocation[] }>("GET", "/admin/credentials/revocations")).revocations);
    setHolders((await api<{ holders: typeof holders }>("GET", "/admin/credentials/holders")).holders);
  }
  useEffect(() => {
    if (user?.role === "ADMIN") refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "ADMIN") return <section>관리자 계정으로 로그인하세요.</section>;

  const select = async (id: number) => {
    const a = (await api<{ application: Application }>("GET", `/admin/career-applications/${id}`)).application;
    setCurrent(a);
    setSubjectName(a.subjectName ?? "");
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
  const save = () =>
    current &&
    say(
      (async () => {
        await api("PUT", `/admin/career-applications/${current.id}/items`, itemsBody());
        await select(current.id);
      })(),
      "저장했습니다.",
    );
  /** approval always saves what is on screen first (approving unsaved input failed before) */
  const approve = () =>
    current &&
    say(
      (async () => {
        const m = previewMonths(items);
        if (!confirm(`이 내용으로 저장 후 승인합니다.\n업종별 인정 개월 수: ${m.map((x, i) => `${CATEGORY_NAMES[i]} ${x}`).join(" / ")}`)) return;
        await api("PUT", `/admin/career-applications/${current.id}/items`, itemsBody());
        await api("POST", `/admin/career-applications/${current.id}/approve`, {});
        await refresh();
        setCurrent(null);
      })(),
      "저장 후 승인했습니다.",
    );
  const act = (path: string, body: unknown, ok: string) => say(api("POST", path, body).then(refresh).then(() => setCurrent(null)), ok);

  /** issue / update with the admin's MetaMask, then report the hash (the backend only reads the chain). */
  const send = (i: Issuance) =>
    say(
      (async () => {
        const cfg = await appConfig();
        const signer = await connectLinkedWallet(user!.walletAddress ?? "", cfg.chainId);
        const t = i.tx!;
        const data =
          t.function === "issue"
            ? iface.encodeFunctionData("issue", [t.owner, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature])
            : iface.encodeFunctionData("update", [t.tokenId, t.expectedVersion, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature]);
        const r = await sendTx(signer, { to: cfg.careerSBT!.address, data, label: t.function === "issue" ? "경력증명 발급" : "경력증명 갱신", expectedFrom: user!.walletAddress });
        await api("POST", `/admin/credentials/issuances/${i.id}/submitted`, { txHash: r.hash });
        await refresh();
      })(),
      "트랜잭션을 보내고 보고했습니다.",
    );
  const revoke = (r: Revocation) =>
    say(
      (async () => {
        const cfg = await appConfig();
        const signer = await connectLinkedWallet(user!.walletAddress ?? "", cfg.chainId);
        const tx = await sendTx(signer, { to: cfg.careerSBT!.address, data: iface.encodeFunctionData("revoke", [r.tx!.tokenId, r.tx!.expectedVersion]), label: "경력증명 철회", expectedFrom: user!.walletAddress });
        await api("POST", `/admin/credentials/revocations/${r.id}/submitted`, { txHash: tx.hash });
        await refresh();
      })(),
      "철회 트랜잭션을 보내고 보고했습니다. 사유는 체인에 기록되지 않습니다.",
    );

  return (
    <>
      <WalletBanner linked={user.walletAddress} />
      <section>
        <h2>경력 신청 심사</h2>
        <p className="muted">신청 상태는 서류 심사 결과이며, 경력증명(SBT)의 발급·유효 상태와는 별개입니다. 발급은 아래 "경력증명(SBT) 발급"에서 진행합니다.</p>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {["PENDING", "APPROVED", "REJECTED", "CANCELLED"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <ul>
          {apps.map((a) => (
            <li key={a.id}>
              신청 #{a.id} · 근로자 {a.workerId} · 신청 상태: {APPLICATION_LABEL[a.status] ?? a.status} · {a.createdAt.slice(0, 10)} <button onClick={() => say(select(a.id))}>열기</button>
              {a.status === "APPROVED" && <button onClick={() => act("/admin/credentials/issuances", { applicationId: a.id }, "발급을 준비했습니다 (근로자 동의 대기).")}>발급 준비</button>}
            </li>
          ))}
        </ul>
      </section>

      {current && (
        <section>
          <h2>신청 #{current.id}</h2>
          {current.evidence.map((f) => (
            <button key={f.id} disabled={f.deletedAt !== null} onClick={() => say(downloadBlobUrl(`/files/${f.id}`).then((u) => window.open(u, "_blank")))}>
              증빙 PDF 열기
            </button>
          ))}
          <label>성명 (증빙 기재)</label>
          <input value={subjectName} onChange={(e) => setSubjectName(e.target.value)} />
          {items.map((it, k) => (
            <div key={k} style={{ borderTop: "1px solid #dde1e8", marginTop: 8 }}>
              <label>사업장명 / 사업자등록번호(선택)</label>
              <input value={it.workplaceName} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, workplaceName: e.target.value } : x)))} />
              <input value={it.businessNumber} placeholder="000-00-00000" onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, businessNumber: e.target.value } : x)))} />
              <label>업종 / 직무(선택)</label>
              <select value={it.workCategoryCode} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, workCategoryCode: Number(e.target.value) } : x)))}>
                <option value={0}>업종 선택</option>
                {CATEGORY_NAMES.map((c, j) => (
                  <option key={j} value={j + 1}>
                    {j + 1} {c}
                  </option>
                ))}
              </select>
              <input value={it.jobTitle} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, jobTitle: e.target.value } : x)))} />
              <label>근로 기록이 있는 달 (YYYY-MM, 쉼표로 구분)</label>
              <input value={it.verifiedMonths} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, verifiedMonths: e.target.value } : x)))} />
            </div>
          ))}
          <button onClick={() => setItems([...items, emptyItem()])}>경력 추가</button>
          <label>
            <input type="checkbox" style={{ width: "auto" }} checked={cross} onChange={(e) => setCross(e.target.checked)} /> 같은 사업장·같은 달의 다른 업종 근무를 증빙으로 확인함
          </label>
          <p className="muted">
            업종별 인정 개월 수 미리보기 (사업장·업종·연월 중복 제거): {previewMonths(items).map((m, i) => `${CATEGORY_NAMES[i]} ${m}`).join(" / ")}
          </p>
          <button onClick={save}>저장</button>
          <button onClick={approve}>저장 후 승인</button>
          <label>반려 사유</label>
          <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
          <button onClick={() => act(`/admin/career-applications/${current.id}/reject`, { reason: rejectReason }, "반려했습니다 (임시 자료 삭제).")}>반려</button>
        </section>
      )}

      <section>
        <h2>경력증명(SBT) 발급</h2>
        <ul>
          {issuances.map((i) => (
            <li key={i.id}>
              발급 #{i.id} · 신청 #{i.applicationId} · {i.kind === "ISSUE" ? "최초 발급" : "갱신·재활성화"} v{i.targetVersion} · 발급 상태: {ISSUANCE_LABEL[i.state] ?? i.state}
              {i.note && <span className="muted"> ({i.note})</span>}
              {i.state === "CONSENTED" && i.tx && <button onClick={() => send(i)}>MetaMask로 {i.tx.function === "issue" ? "발급" : "갱신"}</button>}
              {["SUBMITTED", "CONSENTED", "PREPARED"].includes(i.state) && <button onClick={() => say(api("POST", `/admin/credentials/issuances/${i.id}/reconcile`).then(refresh))}>체인 다시 확인</button>}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>철회</h2>
        <p className="muted">철회 사유는 SlotIn DB에만 기록되며 관리자와 해당 근로자만 볼 수 있습니다. 체인에는 철회 여부만 남습니다.</p>
        <p className="muted">근로자는 관리자 승인 없이 자신의 경력증명을 직접 철회할 수 있습니다(아래 목록에 "본인 철회"로 표시, 사유는 선택). 관리자 철회는 아래에서 사유를 기록한 뒤 관리자 지갑으로 직접 보냅니다.</p>
        <h3>관리자 철회</h3>
        <label>철회 대상 근로자 (유효한 경력증명 보유자만 선택 가능)</label>
        <select value={rev.workerId} onChange={(e) => setRev({ ...rev, workerId: e.target.value })}>
          <option value="">근로자 선택</option>
          {holders.map((h) => (
            <option key={h.workerId} value={h.workerId} disabled={h.status !== "ACTIVE"}>
              {h.email} · {h.wallet.slice(0, 8)}… · {h.tokenId ? `토큰 #${h.tokenId} v${h.version} ${h.status === "ACTIVE" ? "유효" : "철회됨"}` : "경력증명 없음"}
            </option>
          ))}
        </select>
        <label>사유 코드</label>
        <select value={rev.reasonCode} onChange={(e) => setRev({ ...rev, reasonCode: e.target.value })}>
          {REASONS.map(([c, t]) => (
            <option key={c} value={c}>
              {t}
            </option>
          ))}
        </select>
        <label>상세 사유</label>
        <textarea value={rev.reasonDetail} onChange={(e) => setRev({ ...rev, reasonDetail: e.target.value })} />
        <button disabled={rev.workerId === ""} onClick={() => act("/admin/credentials/revocations", { workerId: Number(rev.workerId), reasonCode: rev.reasonCode, reasonDetail: rev.reasonDetail }, "철회 사유를 기록했습니다. MetaMask로 철회를 보내세요.")}>사유 기록</button>
        <ul>
          {revocations.map((r) => (
            <li key={r.id}>
              철회 #{r.id} · {r.initiator === "HOLDER" ? "본인 철회" : "관리자 철회"} · 근로자 {r.workerId} · 토큰 #{r.tokenId} · {r.reasonCode}
              {r.reasonDetail && ` (${r.reasonDetail})`} · {REVOCATION_LABEL[r.state] ?? r.state}
              {r.note && <span className="muted"> ({r.note})</span>}
              {r.state === "PREPARED" && r.tx && (
                <>
                  <button onClick={() => revoke(r)}>MetaMask로 철회</button>
                  <button onClick={() => say(api("POST", `/admin/credentials/revocations/${r.id}/cancel`).then(refresh))}>취소</button>
                </>
              )}
              {r.state === "SUBMITTED" && <button onClick={() => say(api("POST", `/admin/credentials/revocations/${r.id}/reconcile`).then(refresh))}>체인 다시 확인</button>}
            </li>
          ))}
        </ul>
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
