/**
 * Employer workplaces (stage 9 API, DECISIONS.md §10-2): register a workplace with one evidence file (business
 * registration certificate: PDF / JPG / PNG), re-review an approved workplace or re-apply after rejection /
 * revocation / cancellation (new submission; the approved details stay in effect until the new one is
 * approved), cancel a pending submission. The business number of a workplace never changes; another number
 * is another workplace. The on-chain employer role is granted by the admin after the first approval.
 */
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { api, downloadBlobUrl, uploadForm } from "../lib/api.ts";
import { CATEGORY } from "../lib/jobs.ts";

interface Submission {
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
interface Workplace {
  id: number;
  businessNumber: string;
  status: string;
  approved: Submission | null;
  pending: Submission | null;
  submissions: Submission[];
}

export const SUBMISSION_LABEL: Record<string, string> = { PENDING: "심사 대기", APPROVED: "승인", REJECTED: "반려", CANCELLED: "취소", REVOKED: "승인 철회", SUPERSEDED: "새 승인으로 대체" };
const empty = { name: "", businessNumber: "", address: "", workCategoryCode: "0" };

export function EmployerWorkplaces() {
  const { user } = useSession();
  const [list, setList] = useState<Workplace[]>([]);
  const [form, setForm] = useState(empty);
  const [file, setFile] = useState<File | null>(null);
  const [resubmit, setResubmit] = useState<{ id: number; name: string; address: string; workCategoryCode: string; file: File | null } | null>(null);
  const [msg, setMsg] = useState("");
  const say = (p: Promise<unknown>, ok?: string) => p.then(() => ok && setMsg(ok), (e: Error) => setMsg(`실패: ${e.message}`));
  const refresh = async () => setList((await api<{ workplaces: Workplace[] }>("GET", "/workplaces")).workplaces);
  useEffect(() => {
    if (user?.role === "EMPLOYER" && user.walletAddress) refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user?.role !== "EMPLOYER") return <section>사업주 계정으로 로그인하세요.</section>;
  if (!user.walletAddress) return <section>먼저 지갑을 연결하세요.</section>;

  const register = () =>
    say(
      (async () => {
        if (form.workCategoryCode === "0") throw new Error("업종을 선택하세요");
        if (file === null) throw new Error("사업자등록증 파일을 선택하세요");
        await uploadForm("/workplaces", form, "document", file);
        setForm(empty);
        setFile(null);
        await refresh();
      })(),
      "사업장 신청을 제출했습니다. 관리자 심사 후 승인됩니다.",
    );
  const sendResubmit = () =>
    resubmit &&
    say(
      (async () => {
        if (resubmit.workCategoryCode === "0") throw new Error("업종을 선택하세요");
        if (resubmit.file === null) throw new Error("증빙 파일을 선택하세요");
        await uploadForm(`/workplaces/${resubmit.id}/submissions`, { name: resubmit.name, address: resubmit.address, workCategoryCode: resubmit.workCategoryCode }, "document", resubmit.file);
        setResubmit(null);
        await refresh();
      })(),
      "재신청을 제출했습니다. 승인 전까지는 기존 승인 정보가 유지됩니다.",
    );
  const cancel = (w: Workplace) => w.pending && say(api("POST", `/workplaces/${w.id}/submissions/${w.pending.id}/cancel`).then(refresh), "대기 중인 신청을 취소했습니다.");
  const openFile = (id: number) => say(downloadBlobUrl(`/files/${id}`).then((u) => window.open(u, "_blank")));

  return (
    <>
      <section>
        <h2>사업장 등록</h2>
        <p className="muted">사업장마다 상호, 사업자등록번호, 주소, 업종(근무 분야)과 사업자등록증 1개(PDF·JPG·PNG, 10MB 이하)를 제출합니다. 사업자등록번호는 형식·체크섬만 검사하며 국세청 진위 조회는 하지 않습니다. 등록 후 번호는 바꿀 수 없습니다.</p>
        <label>상호</label>
        <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={100} />
        <label>사업자등록번호</label>
        <input value={form.businessNumber} placeholder="000-00-00000" onChange={(e) => setForm({ ...form, businessNumber: e.target.value })} />
        <label>주소</label>
        <input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} maxLength={200} />
        <label>업종 (공고의 근무 분야가 됩니다)</label>
        <select value={form.workCategoryCode} onChange={(e) => setForm({ ...form, workCategoryCode: e.target.value })}>
          <option value="0">업종 선택</option>
          {CATEGORY.map((c, i) => (
            <option key={i} value={i + 1}>
              {i + 1} {c}
            </option>
          ))}
        </select>
        <label>사업자등록증</label>
        <input type="file" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <button onClick={register}>신청</button>
      </section>

      <section>
        <h2>내 사업장</h2>
        {list.length === 0 && <p className="muted">등록한 사업장이 없습니다.</p>}
        {list.map((w) => (
          <div key={w.id} style={{ borderTop: "1px solid #dde1e8", marginTop: 8, paddingTop: 8 }}>
            <strong>
              사업장 #{w.id} · {w.businessNumber}
            </strong>{" "}
            · 상태: {SUBMISSION_LABEL[w.status] ?? w.status}
            {w.approved && (
              <div className="ok">
                효력 있는 승인 정보: {w.approved.name} · {w.approved.address} · {CATEGORY[w.approved.workCategoryCode - 1]}
              </div>
            )}
            {w.pending && (
              <div>
                {w.approved ? "재검토" : "신청"} 심사 대기: {w.pending.name} · {CATEGORY[w.pending.workCategoryCode - 1]} <button onClick={() => cancel(w)}>대기 중인 신청 취소</button>
              </div>
            )}
            {!w.pending && (
              <button onClick={() => setResubmit({ id: w.id, name: w.approved?.name ?? w.submissions.at(-1)?.name ?? "", address: w.approved?.address ?? w.submissions.at(-1)?.address ?? "", workCategoryCode: "0", file: null })}>
                {w.approved ? "재검토 신청 (정보 변경)" : "재신청"}
              </button>
            )}
            {resubmit?.id === w.id && (
              <div>
                <label>상호 / 주소</label>
                <input value={resubmit.name} onChange={(e) => setResubmit({ ...resubmit, name: e.target.value })} />
                <input value={resubmit.address} onChange={(e) => setResubmit({ ...resubmit, address: e.target.value })} />
                <label>업종</label>
                <select value={resubmit.workCategoryCode} onChange={(e) => setResubmit({ ...resubmit, workCategoryCode: e.target.value })}>
                  <option value="0">업종 선택</option>
                  {CATEGORY.map((c, i) => (
                    <option key={i} value={i + 1}>
                      {i + 1} {c}
                    </option>
                  ))}
                </select>
                <label>증빙 파일</label>
                <input type="file" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setResubmit({ ...resubmit, file: e.target.files?.[0] ?? null })} />
                <button onClick={sendResubmit}>제출</button>
                <button onClick={() => setResubmit(null)}>닫기</button>
              </div>
            )}
            <details>
              <summary>신청 이력 ({w.submissions.length})</summary>
              <ul>
                {w.submissions.map((s) => (
                  <li key={s.id}>
                    #{s.id} · {SUBMISSION_LABEL[s.status] ?? s.status} · {s.name} · {CATEGORY[s.workCategoryCode - 1]} · {s.createdAt.slice(0, 10)}
                    {s.rejectReason && ` · 반려 사유: ${s.rejectReason}`}
                    {s.revokeReason && ` · 철회 사유: ${s.revokeReason}`}
                    {s.evidence.map((f) => (
                      <button key={f.id} disabled={f.deletedAt !== null} onClick={() => openFile(f.id)}>
                        증빙 {f.deletedAt ? "(삭제됨)" : "열기"}
                      </button>
                    ))}
                  </li>
                ))}
              </ul>
            </details>
          </div>
        ))}
      </section>
      {msg && <p className={msg.startsWith("실패") ? "fail" : "ok"}>{msg}</p>}
    </>
  );
}
