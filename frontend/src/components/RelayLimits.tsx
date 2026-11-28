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

export function useRelayLimits(): RelayLimits | null {
  const { user } = useSession();
  const key = user ? `${user.id}:${user.walletAddress ?? ""}` : null;
  const [state, setState] = useState<{ key: string; limits: RelayLimits } | null>(null);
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
          if (alive && limits !== null) setState({ key, limits });
        })
        .catch(() => undefined);
    load(false);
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
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return state !== null && state.key === key ? state.limits : null;
}

/** "Faucet unavailable" reason, or null when it may be used. */
export function faucetBlockedReason(l: RelayLimits | null): string | null {
  if (l === null) return "대납 한도를 불러오는 중";
  if (!l.usage.faucetAvailable) return `테스트 토큰 받기는 24시간에 ${l.usage.faucetLimit}번만 대납됩니다. 다음 가능: ${fmt(l.usage.faucetNextAt)}`;
  return null;
}

/**
 * "가스비 대납 잔여" card: remaining general sponsored calls (rolling 24 h). The test-token faucet and balance
 * are in the header account menu ("테스트 토큰 받기"). Admin accounts are never sponsored.
 */
export function GasCard() {
  const { user } = useSession();
  const limits = useRelayLimits();
  if (user?.role === "ADMIN") return null;
  const u = limits?.usage;
  return (
    <div className="card">
      <div className="row">
        <b>가스비 대납 잔여</b>
        <b>{u ? `${u.generalRemaining} / ${u.generalLimit}회` : "조회 중"}</b>
      </div>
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
