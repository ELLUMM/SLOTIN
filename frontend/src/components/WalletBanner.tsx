/**
 * Live check of MetaMask against the signed-in account: shows a warning (and how to fix it) when MetaMask is
 * missing, the current MetaMask account is not the linked wallet or the network is not the expected chain.
 * Nothing is shown when everything matches (the header already shows the linked wallet). Reads eth_accounts
 * only (no connection prompt) and follows accountsChanged / chainChanged.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { shortAddr } from "../lib/format.ts";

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
  if (window.ethereum === undefined) return <div className="notice warn">MetaMask가 설치되어 있지 않습니다. Chrome 확장 프로그램을 설치하세요.</div>;
  if (linked === null)
    return (
      <div className="notice warn">
        이 계정에는 연결된 지갑이 없습니다. <Link to="/wallet">지갑 연결</Link>
      </div>
    );
  if (account !== null && account.toLowerCase() !== linked.toLowerCase()) {
    return (
      <div className="notice warn" role="alert">
        MetaMask 현재 계정({shortAddr(account)})이 이 계정의 지갑({shortAddr(linked)})이 아닙니다. MetaMask에서 계정을 전환하세요. 전환 전에는 서명과 트랜잭션이 거부됩니다.
      </div>
    );
  }
  if (chainId !== undefined && chain !== null && chain !== chainId) return <div className="notice warn">MetaMask 네트워크(chainId {chain})를 {chainId}로 바꾸세요.</div>;
  return null;
}
