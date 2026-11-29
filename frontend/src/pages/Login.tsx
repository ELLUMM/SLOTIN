import { type FormEvent, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import logo from "../assets/logo-light.png";
import { homeOf } from "../components/AppHeader.tsx";
import { api, type PublicUser, setToken } from "../lib/api.ts";

function Eye({ shown }: { shown: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
      {shown && <path d="m3 3 18 18" />}
    </svg>
  );
}

function PasswordField({ id, label, value, onChange, autoComplete }: { id: string; label: string; value: string; onChange: (v: string) => void; autoComplete: string }) {
  const [shown, setShown] = useState(false);
  return (
    <label className="field" htmlFor={id}>
      {label}
      <span className="password">
        <input id={id} type={shown ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} required />
        <button className="eye" type="button" aria-label={shown ? "비밀번호 숨기기" : "비밀번호 보기"} aria-pressed={shown} onClick={() => setShown(!shown)}>
          <Eye shown={shown} />
        </button>
      </span>
    </label>
  );
}

export function Login() {
  const { setUser, notice } = useSession();
  const navigate = useNavigate();
  // back to the page that needed the login (e.g. after the session expired there)
  const from = (useLocation().state as { from?: string } | null)?.from;
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [role, setRole] = useState<PublicUser["role"]>("WORKER");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const switchMode = (m: "login" | "signup") => {
    setMode(m);
    setError("");
    setPassword("");
    setConfirm("");
    document.title = `SlotIn | ${m === "login" ? "로그인" : "회원가입"}`;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (mode === "signup" && password !== confirm) return setError("비밀번호가 일치하지 않습니다.");
    setBusy(true);
    try {
      if (mode === "signup") await api("POST", "/auth/signup", { email, password, role });
      const r = await api<{ token: string; user: PublicUser }>("POST", "/auth/login", { email, password });
      setToken(r.token);
      setUser(r.user);
      navigate(from && from !== "/login" ? from : homeOf(r.user.role), { replace: true });
    } catch (err) {
      setPassword("");
      setConfirm("");
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login-screen">
      <section className="login-intro" aria-label="서비스 소개">
        <img src={logo} alt="SlotIn" width={182} height={33} />
        <div className="login-hero">
          <p className="eyebrow">VERIFIED CAREER, BETTER MATCH.</p>
          <h1>
            검증된 경력으로,
            <br />
            오늘 바로 일하세요.
          </h1>
          <p>필요한 순간, 믿을 수 있는 근로자와 사업장을 연결합니다.</p>
        </div>
        <div className="login-features">
          <span>경력증명 확인</span>
          <span>급여 사전 예치</span>
          <span>가스비 대납</span>
        </div>
      </section>
      <section className="login-right">
        <div className="auth">
          <div className="auth-tabs" role="tablist" aria-label="계정 메뉴">
            <button type="button" role="tab" className={mode === "login" ? "on" : ""} aria-selected={mode === "login"} onClick={() => switchMode("login")}>
              로그인
            </button>
            <button type="button" role="tab" className={mode === "signup" ? "on" : ""} aria-selected={mode === "signup"} onClick={() => switchMode("signup")}>
              회원가입
            </button>
          </div>
          {notice && mode === "login" && (
            <div className="notice warn" role="status">
              {notice}
            </div>
          )}
          <form onSubmit={submit} role="tabpanel">
            {mode === "signup" && (
              <div className="field">
                가입 유형
                <div className="role-pick">
                  <label>
                    <input type="radio" name="role" checked={role === "WORKER"} onChange={() => setRole("WORKER")} />
                    근로자
                  </label>
                  <label>
                    <input type="radio" name="role" checked={role === "EMPLOYER"} onChange={() => setRole("EMPLOYER")} />
                    사업주
                  </label>
                </div>
              </div>
            )}
            <label className="field" htmlFor="email">
              이메일
              <input id="email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </label>
            <PasswordField id="password" label="비밀번호" value={password} onChange={setPassword} autoComplete={mode === "login" ? "current-password" : "new-password"} />
            {mode === "signup" && <PasswordField id="confirmPassword" label="비밀번호 확인" value={confirm} onChange={setConfirm} autoComplete="new-password" />}
            {error && (
              <p className="auth-msg" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="primary-lg" disabled={busy}>
              {mode === "login" ? "로그인" : "회원가입"}
            </button>
          </form>
          <div className="auth-verify">
            <span>경력을 확인하고 싶은 기업이라면</span>
            <a className="link" href="/verify.html">
              경력 검증
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
