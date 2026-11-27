import { Link } from "react-router";
import { useSession } from "../App.tsx";

export function Home() {
  const { user } = useSession();
  if (user === null) return null;
  return (
    <section>
      <h2>내 계정</h2>
      <p>
        {user.email} · {user.role} · 지갑 {user.walletAddress ?? "미연결"}
      </p>
      {user.walletAddress === null && <Link to="/wallet">지갑 연결하기</Link>}
      <p className="muted">외부 검증 페이지: <a href="/verify.html">/verify.html</a> (SlotIn 서버 없이 동작)</p>
    </section>
  );
}
