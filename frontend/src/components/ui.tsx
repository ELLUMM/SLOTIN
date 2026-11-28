/** Small presentational building blocks of the SlotIn design (style.css). */
import { type ReactNode, useEffect, useRef, useState } from "react";

export function Card({ children, className = "", title, action }: { children?: ReactNode; className?: string; title?: ReactNode; action?: ReactNode }) {
  return (
    <div className={`card ${className}`}>
      {(title || action) && (
        <div className="card-head">
          {typeof title === "string" ? <h2>{title}</h2> : title}
          {action}
        </div>
      )}
      {children}
    </div>
  );
}

export type Tone = "blue" | "warn" | "ok" | "gray" | "bad";
export function Tag({ children, tone = "blue" }: { children: ReactNode; tone?: Tone }) {
  return <span className={`tag ${tone === "blue" ? "" : tone}`}>{children}</span>;
}

export function PageTitle({ sub, title, action }: { sub?: string; title: string; action?: ReactNode }) {
  return (
    <div className="title-row">
      <div>
        {sub && <p className="page-sub">{sub}</p>}
        <h1>{title}</h1>
      </div>
      {action}
    </div>
  );
}

export function Metrics({ items, active, onPick }: { items: { label: string; value: ReactNode; warn?: boolean }[]; active?: string; onPick?: (label: string) => void }) {
  return (
    <div className="metrics">
      {items.map((m) =>
        onPick ? (
          <button key={m.label} type="button" className={`metric ${active === m.label ? "on" : ""}`} onClick={() => onPick(m.label)} aria-pressed={active === m.label}>
            <span className="label">{m.label}</span>
            <b className={m.warn ? "warn" : ""}>{m.value}</b>
          </button>
        ) : (
          <div key={m.label} className="metric">
            <span className="label">{m.label}</span>
            <b className={m.warn ? "warn" : ""}>{m.value}</b>
          </div>
        ),
      )}
    </div>
  );
}

export function Filters({ items, value, onChange }: { items: string[]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="filters" role="group" aria-label="보기 선택">
      {items.map((x) => (
        <button key={x} type="button" className={`filter ${x === value ? "on" : ""}`} aria-pressed={x === value} onClick={() => onChange(x)}>
          {x}
        </button>
      ))}
    </div>
  );
}

export function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="detail">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  );
}

export const Empty = ({ children = "해당 내역이 없습니다." }: { children?: ReactNode }) => <div className="empty">{children}</div>;

export const ClockIcon = () => (
  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="#718096" strokeWidth="1.7" aria-hidden="true">
    <circle cx="10" cy="10" r="8" />
    <path d="M10 5v5l-3 2" />
  </svg>
);

/** Native <dialog> modal (Esc and backdrop close). */
export function Modal({ open, title, onClose, children, wide = false }: { open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={`modal ${wide ? "wide" : ""}`} onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label={title}>
      {open && (
        <>
          <div className="modal-head">
            <h2>{title}</h2>
            <button type="button" className="icon-btn" aria-label="닫기" onClick={onClose}>
              ✕
            </button>
          </div>
          <hr className="rule" />
          {children}
        </>
      )}
    </dialog>
  );
}

/** Status message of an async action: "실패: …" is an error, anything else progress / success. */
export function useMessage(): [string, (m: string) => void, (p: Promise<unknown>, ok?: string) => Promise<void>] {
  const [msg, setMsg] = useState("");
  const say = (p: Promise<unknown>, ok?: string) =>
    p.then(
      () => {
        if (ok) setMsg(ok);
      },
      (e: Error) => setMsg(`실패: ${e.message}`),
    );
  return [msg, setMsg, say];
}

export function Toast({ msg, onClose }: { msg: string; onClose: () => void }) {
  if (!msg) return null;
  const error = msg.startsWith("실패");
  return (
    <div className={`notice toast ${error ? "error" : "ok"}`} role={error ? "alert" : "status"}>
      <div className="row">
        <span>{msg}</span>
        <button type="button" className="icon-btn" aria-label="메시지 닫기" onClick={onClose}>
          ✕
        </button>
      </div>
    </div>
  );
}

/** Re-renders every `ms` so remaining times stay current. */
export function useTick(ms = 30_000): number {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

/** Long hex values and CIDs inside a check detail are shortened (head…tail); the full text stays in the tooltip. */
const shortenTokens = (text: string) => text.replace(/\b(0x[0-9a-fA-F]{20,}|baf[a-z2-7]{30,})\b/g, (t) => `${t.slice(0, 10)}…${t.slice(-6)}`);

/** Verification results: name, optional detail on its own line (one line, shortened), result label. */
export function CheckList({ checks, okLabel = "일치", failLabel = "불일치", okTone = "blue" }: { checks: readonly { name: string; ok: boolean; detail?: string }[]; okLabel?: string; failLabel?: string; okTone?: string }) {
  return (
    <ul className="checks">
      {checks.map((c, i) => (
        <li key={i}>
          <span className="check-text">
            <span className="check-name">{c.name}</span>
            {c.detail && (
              <span className="check-detail" title={c.detail}>
                {shortenTokens(c.detail)}
              </span>
            )}
          </span>
          <b className={c.ok ? okTone : "fail"}>{c.ok ? okLabel : failLabel}</b>
        </li>
      ))}
    </ul>
  );
}
