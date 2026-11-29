/**
 * Gas-sponsoring limits of the signed-in account (DECISIONS.md §16 F): remaining general sponsored calls,
 * faucet availability and the next time each becomes available (rolling 24 h). Function first; the layout is
 * left to the UI/UX stage. The values are per account: they are reloaded after each sponsored request and on
 * logout / account / MetaMask account switch, and a result of a previous account is never shown.
 */
import { useEffect, useState } from "react";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { limitsStore, type RelayLimits } from "../lib/relay.ts";

const fmt = (iso: string | null) => (iso === null ? "-" : new Date(iso).toLocaleString("ko-KR"));

export interface RelayLimitsLoad {
  limits: RelayLimits | null;
  /** the last load failed (network, session, server): shown with a retry, never as "loading" forever */
  error: string | null;
  retry(): void;
}

export function useRelayLimitsLoad(): RelayLimitsLoad {
  const { user } = useSession();
  const key = user ? `${user.id}:${user.walletAddress ?? ""}` : null;
  const [state, setState] = useState<{ key: string; limits: RelayLimits | null; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (key === null || !user?.walletAddress) {
      setState(null);
      return;
    }
    let alive = true;
    const load = (refresh: boolean) =>
      limitsStore
        .load(key, () => api<RelayLimits>("GET", "/relay/limits"), refresh)
        .then((limits) => {
          if (alive && limits !== null) setState({ key, limits, error: null });
        })
        .catch((e: Error) => {
          if (alive) setState((s) => ({ key, limits: s?.key === key ? s.limits : null, error: e.message }));
        });
    load(attempt > 0);
    const unsubscribe = limitsStore.subscribe(() => load(true));
    // MetaMask account switch: drop and reload (the linked wallet itself is checked before every signature)
    const onAccounts = () => {
      limitsStore.reset();
      setState(null);
      load(true);
    };
    const eth = window.ethereum as (typeof window.ethereum & { removeListener?(e: string, cb: () => void): void }) | undefined;
    eth?.on?.("accountsChanged", onAccounts);
    return () => {
      alive = false;
      unsubscribe();
      eth?.removeListener?.("accountsChanged", onAccounts);
    };
  }, [key, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = state !== null && state.key === key ? state : null;
  return { limits: mine?.limits ?? null, error: mine?.error ?? null, retry: () => setAttempt((n) => n + 1) };
}

export function useRelayLimits(): RelayLimits | null {
  return useRelayLimitsLoad().limits;
}

/** "Faucet unavailable" reason, or null when it may be used. */
export function faucetBlockedReason(l: RelayLimits | null, error: string | null = null): string | null {
  if (l === null) return error === null ? "대납 한도를 불러오는 중" : `대납 한도를 불러오지 못했습니다 (${error})`;
  if (!l.usage.faucetAvailable) return `테스트 토큰 받기는 24시간에 ${l.usage.faucetLimit}번만 대납됩니다. 다음 가능: ${fmt(l.usage.faucetNextAt)}`;
  return null;
}

/**
 * "가스비 대납 잔여" card: remaining general sponsored calls (rolling 24 h). The test-token faucet and balance
 * are in the header account menu ("테스트 토큰 받기"). Admin accounts are never sponsored.
 */
export function GasCard() {
  const { user } = useSession();
  const { limits, error, retry } = useRelayLimitsLoad();
  if (user?.role === "ADMIN") return null;
  const u = limits?.usage;
  return (
    <div className="card">
      <div className="row">
        <b>가스비 대납 잔여</b>
        <b>{u ? `${u.generalRemaining} / ${u.generalLimit}회` : error ? "조회 실패" : "조회 중"}</b>
      </div>
      {!u && error && (
        <p className="muted small">
          대납 한도를 불러오지 못했습니다.{" "}
          <button type="button" className="link plain small" onClick={retry}>
            다시 시도
          </button>
        </p>
      )}
      <div className="bar" aria-hidden="true">
        <span style={{ width: u ? `${(u.generalRemaining / Math.max(1, u.generalLimit)) * 100}%` : "0%" }} />
      </div>
      <p className="muted small">{u && u.generalRemaining === 0 ? `다음 가능 ${fmt(u.generalNextAt)}` : "최근 24시간 기준"}</p>
    </div>
  );
}

export function RelayLimitsPanel({ limits }: { limits: RelayLimits | null }) {
  if (limits === null) return <p className="muted">가스비 대납 한도 조회 중…</p>;
  const u = limits.usage;
  return (
    <p className="muted">
      가스비 대납(최근 24시간): 일반 요청 잔여 {u.generalRemaining}/{u.generalLimit}
      {u.generalRemaining === 0 && ` (다음 가능 ${fmt(u.generalNextAt)})`} · 테스트 토큰 받기 {u.faucetAvailable ? "가능" : `사용함 (다음 가능 ${fmt(u.faucetNextAt)})`} · 지급·반환으로 거래를 끝내는 요청은 횟수에 포함되지 않습니다
    </p>
  );
}
