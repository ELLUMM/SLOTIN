import { useState } from "react";
import { useSession } from "../App.tsx";
import { api, type PublicUser } from "../lib/api.ts";
import { connectWallet } from "../lib/wallet.ts";

/** Wallet linking (stage 8 API): the backend issues an ERC-4361 message, MetaMask signs it (no gas). */
export function WalletLink() {
  const { user, setUser } = useSession();
  const [status, setStatus] = useState("");
  const link = async () => {
    try {
      const signer = await connectWallet();
      const address = await signer.getAddress();
      const issued = await api<{ nonce: string; message: string }>("POST", "/wallet/nonce", { address });
      setStatus("MetaMask에서 서명해 주세요 (가스비 없음)");
      const signature = await signer.signMessage(issued.message);
      const r = await api<{ user: PublicUser }>("POST", "/wallet/link", { nonce: issued.nonce, signature });
      setUser(r.user);
      setStatus(`연결 완료: ${r.user.walletAddress}`);
    } catch (e) {
      setStatus(`실패: ${(e as Error).message}`);
    }
  };
  return (
    <section>
      <h2>지갑 연결</h2>
      <p className="muted">계정당 지갑 1개이며, 연결 후 변경할 수 없습니다.</p>
      {user?.walletAddress ? <p>연결된 지갑: {user.walletAddress}</p> : <button onClick={link}>MetaMask로 연결</button>}
      {status && <p>{status}</p>}
    </section>
  );
}
