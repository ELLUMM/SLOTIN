/**
 * Live check of MetaMask against the signed-in account: shows a warning (and how to fix it) when MetaMask is
 * missing, the current MetaMask account is not the linked wallet or the network is not the expected chain.
 * Nothing is shown when everything matches (the header already shows the linked wallet). Reads eth_accounts
 * only (no connection prompt) and follows accountsChanged / chainChanged.
 *
 * Below it: the signed-in user's sponsored requests whose outcome is not known yet (also after a reload or a new
 * login), with a button that checks them again on the server (never re-sends).
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useSession } from "../App.tsx";
import { api } from "../lib/api.ts";
import { shortAddr } from "../lib/format.ts";
import { CHAIN_UPDATED_EVENT, type RelayView } from "../lib/relay.ts";

const UNFINISHED = ["RECEIVED", "SUBMITTED", "UNKNOWN"];
const UNATTRIBUTED = "outcome unknown: the forwarder nonce was used";

function PendingRelays() {
  const { user } = useSession();
  const [rows, setRows] = useState<RelayView[]>([]);
  const [busy, setBusy] = useState(false);
  const sponsored = user !== null && user.role !== "ADMIN" && user.walletAddress !== null;
  const load = () =>
    api<{ requests: RelayView[] }>("GET", "/relay/requests").then(
      (r) => setRows(r.requests.filter((x) => UNFINISHED.includes(x.status) && Date.now() - new Date(x.requestedAt).getTime() < 24 * 3600 * 1000)),
      () => setRows([]), // informational only: nothing to show when it cannot be read
    );
  useEffect(() => {
    if (!sponsored) return;
    load();
    const onChain = () => void load();
    window.addEventListener(CHAIN_UPDATED_EVENT, onChain);
    return () => window.removeEventListener(CHAIN_UPDATED_EVENT, onChain);
  }, [user?.id, sponsored]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!sponsored || rows.length === 0) return null;
  const recheck = async () => {
    setBusy(true);
    try {
      for (const r of rows) await api("GET", `/relay/requests/${r.id}`);
    } catch {
      /* shown again as unfinished */
    } finally {
      await load();
      setBusy(false);
    }
  };
  return (
    <div className="notice info row" role="status">
      <span>
        결과를 확인 중인 대납 요청:{" "}
        {rows.map((r) => `#${r.id} ${r.function}${r.failureReason?.startsWith(UNATTRIBUTED) ? "(결과 확인 불가 — 다시 보내기 전에 거래 상태를 확인하세요)" : r.txHash ? `(tx ${shortAddr(r.txHash)})` : ""}`).join(", ")} · 자동으로 다시 보내지 않습니다.
      </span>
      <button type="button" className="btn small" disabled={busy} onClick={recheck}>
        결과 확인
      </button>
    </div>
  );
}

export function WalletBanner({ linked, chainId }: { linked: string | null; chainId?: number }) {
  return (
    <>
      <WalletWarning linked={linked} {...(chainId === undefined ? {} : { chainId })} />
      <PendingRelays />
    </>
  );
}

function WalletWarning({ linked, chainId }: { linked: string | null; chainId?: number }) {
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
