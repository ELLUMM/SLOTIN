import { useState } from "react";
import { useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { api, type PublicUser, setToken } from "../lib/api.ts";

export function Login() {
  const { setUser } = useSession();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<PublicUser["role"]>("WORKER");
  const [error, setError] = useState("");

  const submit = async () => {
    setError("");
    try {
      if (mode === "signup") await api("POST", "/auth/signup", { email, password, role });
      const r = await api<{ token: string; user: PublicUser }>("POST", "/auth/login", { email, password });
      setToken(r.token);
      setUser(r.user);
      navigate("/");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section>
      <h2>{mode === "login" ? "로그인" : "회원가입"}</h2>
      <label>이메일</label>
      <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" />
      <label>비밀번호</label>
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} />
      {mode === "signup" && (
        <>
          <label>역할</label>
          <select value={role} onChange={(e) => setRole(e.target.value as PublicUser["role"])}>
            <option value="WORKER">근로자</option>
            <option value="EMPLOYER">사업주</option>
          </select>
        </>
      )}
      <button onClick={submit}>{mode === "login" ? "로그인" : "가입 후 로그인"}</button>
      <button onClick={() => setMode(mode === "login" ? "signup" : "login")} style={{ background: "#fff", color: "#2f5bd3" }}>
        {mode === "login" ? "회원가입" : "로그인으로"}
      </button>
      {error && <p className="fail">{error}</p>}
    </section>
  );
}
