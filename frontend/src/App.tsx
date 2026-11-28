import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router";
import { AppHeader, homeOf, ROLE_LABEL } from "./components/AppHeader.tsx";
import { api, getToken, type PublicUser, setToken } from "./lib/api.ts";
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
}
const SessionContext = createContext<Session>({ user: null, setUser: () => {}, logout: () => {} });
export const useSession = () => useContext(SessionContext);

/** Signed-in (and, when given, role-restricted) route. */
function Need({ role, children }: { role?: PublicUser["role"]; children: ReactNode }) {
  const { user } = useSession();
  const location = useLocation();
  if (user === null) return <Navigate to="/login" state={{ from: location.pathname }} replace />;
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
  };
  if (!ready) return null;
  return (
    <SessionContext.Provider value={{ user, setUser, logout }}>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </SessionContext.Provider>
  );
}
