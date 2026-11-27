import { createContext, useContext, useEffect, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router";
import { api, getToken, type PublicUser, setToken } from "./lib/api.ts";
import { limitsStore } from "./lib/relay.ts";
import { CryptoCheck } from "./pages/CryptoCheck.tsx";
import { Home } from "./pages/Home.tsx";
import { Login } from "./pages/Login.tsx";
import { WalletLink } from "./pages/WalletLink.tsx";
import { MyCareer } from "./pages/MyCareer.tsx";
import { Share } from "./pages/Share.tsx";
import { EmployerJobs } from "./pages/EmployerJobs.tsx";
import { WorkerJobs } from "./pages/WorkerJobs.tsx";
import { EmployerWorkplaces } from "./pages/EmployerWorkplaces.tsx";
import { AdminWorkplaces } from "./pages/AdminWorkplaces.tsx";
import { WorkerCareer } from "./pages/WorkerCareer.tsx";
import { AdminCareer } from "./pages/AdminCareer.tsx";
import { TradeDetail } from "./pages/TradeDetail.tsx";
import { CareerSummary } from "./pages/CareerSummary.tsx";

interface Session {
  user: PublicUser | null;
  setUser(u: PublicUser | null): void;
  logout(): void;
}
const SessionContext = createContext<Session>({ user: null, setUser: () => {}, logout: () => {} });
export const useSession = () => useContext(SessionContext);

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
        <header>
          <strong>SlotIn</strong>
          <Link to="/">홈</Link>
          <Link to="/my-career">My Career Wallet</Link>
          {user?.role === "WORKER" && <Link to="/career/summary">통합 경력</Link>}
          {user?.role === "WORKER" && <Link to="/career">경력 신청·동의</Link>}
          {user?.role === "WORKER" && <Link to="/jobs">공고·지원</Link>}
          {user?.role === "EMPLOYER" && <Link to="/employer/workplaces">사업장</Link>}
          {user?.role === "EMPLOYER" && <Link to="/employer/jobs">공고·채용</Link>}
          {user?.role === "ADMIN" && <Link to="/admin/workplaces">사업장 심사·권한</Link>}
          {user?.role === "ADMIN" && <Link to="/admin/career">경력 심사·발급</Link>}
          <Link to="/dev/crypto-check">암호화·서명 점검</Link>
          {user && (
            <span style={{ marginLeft: "auto" }}>
              {user.email} ({user.role}) <button onClick={logout}>로그아웃</button>
            </span>
          )}
        </header>
        <main>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/" element={user ? <Home /> : <Navigate to="/login" />} />
            <Route path="/wallet" element={user ? <WalletLink /> : <Navigate to="/login" />} />
            <Route path="/dev/crypto-check" element={<CryptoCheck />} />
            {/* no sign-in needed: chain + IPFS only */}
            <Route path="/my-career" element={<MyCareer />} />
            <Route path="/share" element={<Share />} />
            <Route path="/jobs" element={user ? <WorkerJobs /> : <Navigate to="/login" />} />
            <Route path="/employer/jobs" element={user ? <EmployerJobs /> : <Navigate to="/login" />} />
            <Route path="/employer/workplaces" element={user ? <EmployerWorkplaces /> : <Navigate to="/login" />} />
            <Route path="/admin/workplaces" element={user ? <AdminWorkplaces /> : <Navigate to="/login" />} />
            <Route path="/career" element={user ? <WorkerCareer /> : <Navigate to="/login" />} />
            <Route path="/admin/career" element={user ? <AdminCareer /> : <Navigate to="/login" />} />
            <Route path="/career/summary" element={user ? <CareerSummary /> : <Navigate to="/login" />} />
            <Route path="/trades/:jobId" element={user ? <TradeDetail /> : <Navigate to="/login" />} />
          </Routes>
        </main>
      </BrowserRouter>
    </SessionContext.Provider>
  );
}
