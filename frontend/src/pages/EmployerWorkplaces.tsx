/**
 * Employer "내 사업장" (stage 9 API, DECISIONS.md §10-2): register a workplace with one evidence file (business
 * registration certificate: PDF / JPG / PNG), re-review an approved workplace or re-apply after rejection /
 * revocation / cancellation (new submission; the approved details stay in effect until the new one is
 * approved), cancel a pending submission. The business number of a workplace never changes; another number
 * is another workplace. The on-chain employer role is granted by the admin after the first approval.
 */
import { type FormEvent, useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import type { Workplace } from "../components/employer.tsx";
import { Card, Empty, Modal, PageTitle, Tag, type Tone, Toast, useMessage } from "../components/ui.tsx";
import { WalletBanner } from "../components/WalletBanner.tsx";
import { api, downloadBlobUrl, uploadForm } from "../lib/api.ts";
import { dateOnly } from "../lib/format.ts";
import { CATEGORY } from "../lib/jobs.ts";

export const SUBMISSION_LABEL: Record<string, string> = { PENDING: "심사 대기", APPROVED: "승인", REJECTED: "반려", CANCELLED: "취소", REVOKED: "승인 철회", SUPERSEDED: "새 승인으로 대체" };
export const SUBMISSION_TONE: Record<string, Tone> = { PENDING: "warn", APPROVED: "ok", REJECTED: "bad", CANCELLED: "gray", REVOKED: "bad", SUPERSEDED: "gray" };
const MAX_FILE = 10 * 1024 * 1024;

interface FormState {
  workplaceId: number | null;
  name: string;
  businessNumber: string;
  address: string;
  workCategoryCode: string;
  file: File | null;
}
const empty: FormState = { workplaceId: null, name: "", businessNumber: "", address: "", workCategoryCode: "0", file: null };

export function EmployerWorkplaces() {
  const { user } = useSession();
  const [list, setList] = useState<Workplace[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg, say] = useMessage();
  const refresh = async () => {
    setList((await api<{ workplaces: Workplace[] }>("GET", "/workplaces")).workplaces);
    setLoaded(true);
  };
  useEffect(() => {
    if (user?.walletAddress) refresh().catch((e: Error) => setMsg(`실패: ${e.message}`));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (user === null) return null;
  if (!user.walletAddress)
    return (
      <>
        <PageTitle title="내 사업장" />
        <WalletBanner linked={null} />
      </>
    );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (form === null) return;
    setError("");
    if (form.workCategoryCode === "0") return setError("업종을 선택하세요.");
    if (form.file === null || form.file.size === 0 || form.file.size > MAX_FILE || !/\.(pdf|jpe?g|png)$/i.test(form.file.name)) return setError("PDF·JPG·PNG 형식의 10MB 이하 파일을 선택하세요.");
    setBusy(true);
    try {
      if (form.workplaceId === null) {
        await uploadForm("/workplaces", { name: form.name, businessNumber: form.businessNumber, address: form.address, workCategoryCode: form.workCategoryCode }, "document", form.file);
        setMsg("사업장 신청을 제출했습니다. 관리자 심사 후 승인됩니다.");
      } else {
        await uploadForm(`/workplaces/${form.workplaceId}/submissions`, { name: form.name, address: form.address, workCategoryCode: form.workCategoryCode }, "document", form.file);
        setMsg("재신청을 제출했습니다. 승인 전까지는 기존 승인 정보가 유지됩니다.");
      }
      setForm(null);
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const cancel = (w: Workplace) => w.pending && say(api("POST", `/workplaces/${w.id}/submissions/${w.pending.id}/cancel`).then(refresh), "대기 중인 신청을 취소했습니다.");
  const openFile = (id: number) => say(downloadBlobUrl(`/files/${id}`).then((u) => window.open(u, "_blank")));
  const resubmit = (w: Workplace) => {
    const base = w.approved ?? w.submissions.at(-1);
    setError("");
    setForm({ workplaceId: w.id, name: base?.name ?? "", businessNumber: w.businessNumber, address: base?.address ?? "", workCategoryCode: "0", file: null }); // the category is chosen again on purpose
  };

  return (
    <>
      <PageTitle title="내 사업장" />
      <div className="layout">
        <div className="stack">
          {loaded && list.length === 0 && <Card><Empty>등록한 사업장이 없습니다.</Empty></Card>}
          {list.map((w) => {
            const shown = w.pending ?? w.approved ?? w.submissions.at(-1);
            const latest = w.submissions.at(-1);
            return (
              <Card key={w.id}>
                <div className="row">
                  <div className="job-main">
                    <div className="left">
                      <Tag tone={SUBMISSION_TONE[w.status] ?? "gray"}>{w.approved && w.pending ? "승인 · 변경 심사 중" : (SUBMISSION_LABEL[w.status] ?? w.status)}</Tag>
                      <h3>{w.approved?.name ?? shown?.name}</h3>
                    </div>
                    <p className="muted">
                      {CATEGORY[(w.approved ?? shown)!.workCategoryCode - 1]} · {w.businessNumber} · {(w.approved ?? shown)?.address}
                    </p>
                    {w.approved && w.pending && (
                      <p className="small gap-top">
                        변경 신청 심사 대기: {w.pending.name} · {CATEGORY[w.pending.workCategoryCode - 1]}
                      </p>
                    )}
                    {!w.pending && latest?.rejectReason && latest.status === "REJECTED" && <p className="fail small gap-top">반려 사유: {latest.rejectReason}</p>}
                    {!w.pending && latest?.revokeReason && <p className="fail small gap-top">철회 사유: {latest.revokeReason}</p>}
                  </div>
                  <div className="actions">
                    {w.pending ? (
                      <button type="button" className="btn small" onClick={() => cancel(w)}>
                        신청 취소
                      </button>
                    ) : (
                      <button type="button" className="btn small" onClick={() => resubmit(w)}>
                        {w.approved ? "정보 변경 신청" : "다시 신청"}
                      </button>
                    )}
                  </div>
                </div>
                <details className="gap-top">
                  <summary>신청 이력 ({w.submissions.length})</summary>
                  <div className="table-wrap gap-top">
                    <table>
                      <tbody>
                        {w.submissions.map((s) => (
                          <tr key={s.id}>
                            <td>
                              <Tag tone={SUBMISSION_TONE[s.status] ?? "gray"}>{SUBMISSION_LABEL[s.status] ?? s.status}</Tag>
                            </td>
                            <td>
                              {s.name} · {CATEGORY[s.workCategoryCode - 1]}
                              {s.rejectReason && <span className="muted small"> · 반려 사유: {s.rejectReason}</span>}
                              {s.revokeReason && <span className="muted small"> · 철회 사유: {s.revokeReason}</span>}
                            </td>
                            <td>{dateOnly(s.createdAt)}</td>
                            <td className="right">
                              {s.evidence.map((f) => (
                                <button key={f.id} type="button" className="btn small" disabled={f.deletedAt !== null} onClick={() => openFile(f.id)}>
                                  증빙 {f.deletedAt ? "(삭제됨)" : "열기"}
                                </button>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </Card>
            );
          })}
        </div>
        <div className="stack">
          <Card title="새 사업장 등록">
            <p className="muted small">사업장 정보와 사업자등록증을 제출하면 관리자 심사 후 공고를 등록할 수 있습니다.</p>
            <button
              type="button"
              className="btn primary wide"
              onClick={() => {
                setError("");
                setForm(empty);
              }}
            >
              사업장 추가
            </button>
          </Card>
        </div>
      </div>

      <Modal open={form !== null} title={form?.workplaceId ? "사업장 재신청" : "사업장 등록"} onClose={() => setForm(null)}>
        {form && (
          <form onSubmit={submit}>
            <label className="field">
              사업장 이름
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={100} required />
            </label>
            <label className="field">
              사업자등록번호
              <input value={form.businessNumber} placeholder="000-00-00000" readOnly={form.workplaceId !== null} onChange={(e) => setForm({ ...form, businessNumber: e.target.value })} required />
              {form.workplaceId !== null && <span className="hint">사업자등록번호는 바꿀 수 없습니다. 다른 번호는 새 사업장으로 등록하세요.</span>}
            </label>
            <label className="field">
              주소
              <input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} maxLength={200} required />
            </label>
            <label className="field">
              업종
              <select value={form.workCategoryCode} onChange={(e) => setForm({ ...form, workCategoryCode: e.target.value })} required>
                <option value="0">업종 선택</option>
                {CATEGORY.map((c, i) => (
                  <option key={i} value={i + 1}>
                    {c}
                  </option>
                ))}
              </select>
              <span className="hint">공고의 근무 분야가 됩니다.</span>
            </label>
            <label className="field">
              사업자등록증 (PDF·JPG·PNG, 10MB)
              <input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={(e) => setForm({ ...form, file: e.target.files?.[0] ?? null })} required />
            </label>
            {error && (
              <p className="fail small" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="btn primary wide" disabled={busy}>
              심사 신청
            </button>
          </form>
        )}
      </Modal>
      <Toast msg={msg} onClose={() => setMsg("")} />
    </>
  );
}
