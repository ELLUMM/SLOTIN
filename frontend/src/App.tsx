import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router";
import { AppHeader, homeOf, ROLE_LABEL } from "./components/AppHeader.tsx";
import { api, getToken, type PublicUser, SESSION_EXPIRED_EVENT, setToken } from "./lib/api.ts";
import { startChainClock } from "./lib/chain-clock.ts";
import { limitsStore } from "./lib/relay.ts";
import { AdminCareer } from "./pages/AdminCareer.tsx";
import { AdminDashboard } from "./pages/AdminDashboard.tsx";
import { AdminSbt } from "./pages/AdminSbt.tsx";
import { AdminWorkplaces } from "./pages/AdminWorkplaces.tsx";
import { CareerWallet } from "./pages/CareerWallet.tsx";
import { CryptoCheck } from "./pages/CryptoCheck.tsx";
import { EmployerDashboard } from "./pages/EmployerDashboard.tsx";
import { EmployerJobs } from "./pages/EmployerJobs.tsx";
import { EmployerPostingNew } from "./pages/EmployerPostingNew.tsx";
import { EmployerWorkplaces } from "./pages/EmployerWorkplaces.tsx";
import { Login } from "./pages/Login.tsx";
import { Share } from "./pages/Share.tsx";
import { TradeDetail } from "./pages/TradeDetail.tsx";
import { WalletLink } from "./pages/WalletLink.tsx";
import { WorkerCareer } from "./pages/WorkerCareer.tsx";
import { WorkerJobs } from "./pages/WorkerJobs.tsx";
import { WorkerTrades } from "./pages/WorkerTrades.tsx";

interface Session {
  user: PublicUser | null;
  setUser(u: PublicUser | null): void;
  logout(): void;
  /** why the user was signed out (session expired), shown on the login screen once */
  notice: string | null;
}
const SessionContext = createContext<Session>({ user: null, setUser: () => {}, logout: () => {}, notice: null });
export const useSession = () => useContext(SessionContext);

/** Signed-in (and, when given, role-restricted) route. */
function Need({ role, children }: { role?: PublicUser["role"]; children: ReactNode }) {
  const { user } = useSession();
  const location = useLocation();
  if (user === null) return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  if (role && user.role !== role)
    return (
      <div className="card">
        <h2>{ROLE_LABEL[role]} 계정 전용 화면입니다</h2>
        <p className="muted">현재 {ROLE_LABEL[user.role]} 계정으로 로그인되어 있습니다.</p>
      </div>
    );
  return <>{children}</>;
}

function Shell() {
  const { user, logout } = useSession();
  const location = useLocation();
  if (location.pathname === "/login") return user ? <Navigate to={homeOf(user.role)} replace /> : <Login />;
  return (
    <>
      <AppHeader user={user} onLogout={logout} />
      <main className="app-main">
        <Routes>
          <Route path="/" element={user ? <Navigate to={homeOf(user.role)} replace /> : <Navigate to="/login" replace />} />
          <Route path="/wallet" element={<Need><WalletLink /></Need>} />
          {/* worker */}
          <Route path="/jobs" element={<Need role="WORKER"><WorkerJobs /></Need>} />
          <Route path="/trades" element={<Need role="WORKER"><WorkerTrades /></Need>} />
          <Route path="/career" element={<Need role="WORKER"><WorkerCareer /></Need>} />
          <Route path="/career/summary" element={<Navigate to="/career" replace />} />
          {/* no sign-in needed: chain + IPFS only (signed-in workers also see the SlotIn summary) */}
          <Route path="/my-career" element={<CareerWallet />} />
          <Route path="/share" element={<Share />} />
          <Route path="/trades/:jobId" element={<Need><TradeDetail /></Need>} />
          {/* employer */}
          <Route path="/employer" element={<Need role="EMPLOYER"><EmployerDashboard /></Need>} />
          <Route path="/employer/workplaces" element={<Need role="EMPLOYER"><EmployerWorkplaces /></Need>} />
          <Route path="/employer/jobs" element={<Need role="EMPLOYER"><EmployerJobs /></Need>} />
          <Route path="/employer/postings/new" element={<Need role="EMPLOYER"><EmployerPostingNew /></Need>} />
          {/* admin */}
          <Route path="/admin" element={<Need role="ADMIN"><AdminDashboard /></Need>} />
          <Route path="/admin/career" element={<Need role="ADMIN"><AdminCareer /></Need>} />
          <Route path="/admin/sbt" element={<Need role="ADMIN"><AdminSbt /></Need>} />
          <Route path="/admin/workplaces" element={<Need role="ADMIN"><AdminWorkplaces /></Need>} />
          {/* developer tool, not in the menus */}
          <Route path="/dev/crypto-check" element={<CryptoCheck />} />
          <Route path="*" element={<div className="card"><h2>페이지를 찾을 수 없습니다</h2></div>} />
        </Routes>
      </main>
    </>
  );
}

export function App() {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // a request with the JWT got 401: sign out and ask for a new login (the current page is kept as the return
  // path). Transactions already sent keep going on the server and the chain; they are shown after the login.
  useEffect(() => {
    const onExpired = () => {
      limitsStore.reset();
      setUser((u) => {
        if (u !== null) setNotice("로그인이 만료되었습니다. 다시 로그인하세요. 진행 중이던 거래는 서버와 블록체인에 그대로 남아 있으며 다시 로그인하면 이어서 확인합니다.");
        return null;
      });
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);
  useEffect(() => startChainClock(), []);
  useEffect(() => {
    if (getToken() === null) return setReady(true);
    api<{ user: PublicUser }>("GET", "/auth/me")
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setReady(true));
  }, []);
  // a new account or wallet: forget the previous one's relay limits (stale loads are dropped)
  useEffect(() => {
    limitsStore.reset();
  }, [user?.id, user?.walletAddress]);
  const logout = () => {
    limitsStore.reset();
    setToken(null);
    setUser(null);
    setNotice(null);
  };
  const signIn = (u: PublicUser | null) => {
    if (u !== null) setNotice(null);
    setUser(u);
  };
  if (!ready) return null;
  return (
    <SessionContext.Provider value={{ user, setUser: signIn, logout, notice }}>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </SessionContext.Provider>
  );
}
