/**
 * Live check of MetaMask against the signed-in account: shows a warning (and how to fix it) when the current
 * MetaMask account is not the linked wallet or the network is not the expected chain. Reads eth_accounts
 * only (no connection prompt) and follows accountsChanged / chainChanged.
 */
import { useEffect, useState } from "react";

export function WalletBanner({ linked, chainId }: { linked: string | null; chainId?: number }) {
  const [account, setAccount] = useState<string | null>(null);
  const [chain, setChain] = useState<number | null>(null);
  useEffect(() => {
    const eth = window.ethereum;
    if (eth === undefined) return;
    const read = async () => {
      const accounts = (await eth.request({ method: "eth_accounts" })) as string[];
      setAccount(accounts[0] ?? null);
      setChain(Number(await eth.request({ method: "eth_chainId" })));
    };
    read().catch(() => {});
    eth.on?.("accountsChanged", () => void read().catch(() => {}));
    eth.on?.("chainChanged", () => void read().catch(() => {}));
  }, []);
  if (window.ethereum === undefined) return <p className="fail">MetaMask가 설치되어 있지 않습니다 (Chrome 확장 프로그램).</p>;
  if (linked === null) return <p className="fail">이 계정에는 연결된 지갑이 없습니다. 먼저 지갑을 연결하세요.</p>;
  if (account === null) return <p className="muted">MetaMask가 아직 이 사이트에 연결되지 않았습니다. 서명·트랜잭션 때 연결을 요청합니다. 연결된 지갑: {linked}</p>;
  if (account.toLowerCase() !== linked.toLowerCase()) {
    return (
      <p className="fail">
        MetaMask 현재 계정 {account}은(는) 이 계정에 연결된 지갑 {linked}이(가) 아닙니다. MetaMask에서 연결된 지갑으로 전환하세요. 전환 전에는 서명·트랜잭션이 거부됩니다.
      </p>
    );
  }
  if (chainId !== undefined && chain !== null && chain !== chainId) return <p className="fail">MetaMask 네트워크(chainId {chain})를 {chainId}로 바꾸세요.</p>;
  return <p className="ok">MetaMask 계정 확인됨: {account}</p>;
}
