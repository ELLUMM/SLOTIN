import { useState } from "react";
import { useNavigate } from "react-router";
import { useSession } from "../App.tsx";
import { homeOf } from "../components/AppHeader.tsx";
import { Card, PageTitle } from "../components/ui.tsx";
import { api, type PublicUser } from "../lib/api.ts";
import { connectWallet } from "../lib/wallet.ts";

/** Wallet linking (stage 8 API): the backend issues an ERC-4361 message, MetaMask signs it (no gas). */
export function WalletLink() {
  const { user, setUser } = useSession();
  const navigate = useNavigate();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const link = async () => {
    setBusy(true);
    try {
      const signer = await connectWallet();
      const address = await signer.getAddress();
      const issued = await api<{ nonce: string; message: string }>("POST", "/wallet/nonce", { address });
      setStatus("MetaMask에서 서명해 주세요 (가스비 없음)");
      const signature = await signer.signMessage(issued.message);
      const r = await api<{ user: PublicUser }>("POST", "/wallet/link", { nonce: issued.nonce, signature });
      setUser(r.user);
      setStatus("");
    } catch (e) {
      setStatus(`실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageTitle title="지갑 연결" />
      <Card>
        {user?.walletAddress ? (
          <div className="stack">
            <p>
              연결된 지갑 <span className="mono">{user.walletAddress}</span>
            </p>
            <div>
              <button type="button" className="btn primary" onClick={() => navigate(homeOf(user.role))}>
                시작하기
              </button>
            </div>
          </div>
        ) : (
          <div className="stack">
            <p>계정당 지갑 1개를 연결합니다. 연결 후에는 바꿀 수 없습니다.</p>
            <div>
              <button type="button" className="btn primary" onClick={link} disabled={busy}>
                MetaMask로 연결
              </button>
            </div>
          </div>
        )}
        {status && <p className={`gap-top ${status.startsWith("실패") ? "fail" : "muted"}`}>{status}</p>}
      </Card>
    </>
  );
}
