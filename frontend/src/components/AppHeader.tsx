import { useEffect, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import logo from "../assets/logo-dark.png";
import type { PublicUser } from "../lib/api.ts";
import { shortAddr, slotBalance } from "../lib/format.ts";
import { appConfig } from "../lib/api.ts";
import { tokenIface } from "../lib/jobs.ts";
import { CHAIN_UPDATED_EVENT } from "../lib/relay.ts";
import { browserProvider } from "../lib/wallet.ts";
import { AccountMenu } from "./AccountMenu.tsx";

export const ROLE_LABEL: Record<PublicUser["role"], string> = { WORKER: "근로자", EMPLOYER: "사업주", ADMIN: "관리자" };

export const MENUS: Record<PublicUser["role"], [string, string][]> = {
  WORKER: [
    ["/jobs", "공고 찾기"],
    ["/trades", "내 지원·거래"],
    ["/career", "내 경력"],
    ["/my-career", "경력증명 지갑"],
  ],
  EMPLOYER: [
    ["/employer", "대시보드"],
    ["/employer/workplaces", "내 사업장"],
    ["/employer/jobs", "공고·채용·거래"],
    ["/employer/postings/new", "공고 등록"],
  ],
  ADMIN: [
    ["/admin", "대시보드"],
    ["/admin/career", "경력 심사·발급"],
    ["/admin/sbt", "SBT 관리"],
    ["/admin/workplaces", "사업장 심사"],
  ],
};

/** Linked wallet address; a click copies the full address to the clipboard. */
function WalletAddress({ address }: { address: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  const copy = () =>
    navigator.clipboard
      .writeText(address)
      .then(() => setState("copied"))
      .catch(() => setState("failed"));
  return (
    <button type="button" className="wallet-pill copyable" title={`지갑 연결됨 · ${address} (눌러서 복사)`} aria-label={`지갑 주소 복사 ${address}`} onClick={copy}>
      <span className="dot" aria-hidden="true" />
      <span aria-live="polite">{state === "copied" ? "주소 복사됨" : state === "failed" ? "복사 실패" : shortAddr(address)}</span>
    </button>
  );
}

export const homeOf = (role: PublicUser["role"]) => MENUS[role][0][0];

export function AppHeader({ user, onLogout }: { user: PublicUser | null; onLogout: () => void }) {
  return (
    <header className="app-header">
      <div className="app-header-inner">
        <Link to="/" className="app-logo" aria-label="SlotIn 홈">
          <img src={logo} alt="SlotIn" width={150} height={27} />
        </Link>
        <nav className="app-nav" aria-label="주 메뉴">
          {user &&
            MENUS[user.role].map(([to, label]) => (
              <NavLink key={to} to={to} end={to === "/employer" || to === "/admin"} className={({ isActive }) => (isActive ? "active" : "")}>
                {label}
              </NavLink>
            ))}
        </nav>
        <div className="app-account">
          {user ? (
            <>
              {user.walletAddress ? (
                <>
                  {user.role !== "ADMIN" && <WalletBalance wallet={user.walletAddress} />}
                  <WalletAddress address={user.walletAddress} />
                </>
              ) : (
                <Link to="/wallet" className="wallet-pill off">
                  <span className="dot" aria-hidden="true" />
                  지갑 연결 필요
                </Link>
              )}
              <AccountMenu user={user} label={`${user.email.split("@")[0]} · ${ROLE_LABEL[user.role]}`} onLogout={onLogout} />
            </>
          ) : (
            <Link to="/login" className="btn small">
              로그인
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

/**
 * SLOT balance of the linked wallet, read from the chain (MockToken.balanceOf) — never computed from server
 * records. Reloaded after each sponsored transaction (CHAIN_UPDATED_EVENT), on page change, on window focus and
 * on a MetaMask account switch. Hidden when it cannot be read (no MetaMask / wrong network).
 */
function WalletBalance({ wallet }: { wallet: string }) {
  const [balance, setBalance] = useState<bigint | null>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (!window.ethereum) return setBalance(null);
      try {
        const cfg = await appConfig();
        const raw = await browserProvider().call({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("balanceOf", [wallet]) });
        if (alive) setBalance(BigInt(raw));
      } catch {
        if (alive) setBalance(null);
      }
    };
    load();
    const eth = window.ethereum as (typeof window.ethereum & { removeListener?(e: string, cb: () => void): void }) | undefined;
    window.addEventListener(CHAIN_UPDATED_EVENT, load);
    window.addEventListener("focus", load);
    eth?.on?.("accountsChanged", load);
    return () => {
      alive = false;
      window.removeEventListener(CHAIN_UPDATED_EVENT, load);
      window.removeEventListener("focus", load);
      eth?.removeListener?.("accountsChanged", load);
    };
  }, [wallet, pathname]);
  if (balance === null) return null;
  return (
    <span className="wallet-balance" title="연결된 지갑의 SLOT 잔액 (체인 조회)">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 7a2 2 0 0 1 2-2h11a1 1 0 0 1 1 1v2" />
        <path d="M4 7v10a2 2 0 0 0 2 2h13a1 1 0 0 0 1-1v-3" />
        <path d="M20 10h-4a2 2 0 0 0 0 4h4a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1Z" />
      </svg>
      <b>{slotBalance(balance)} SLOT</b>
    </span>
  );
}
