/** MetaMask (EIP-1193) access through ethers. Chrome + MetaMask only in the MVP. */
import { BrowserProvider, type Eip1193Provider, type JsonRpcSigner } from "ethers";

declare global {
  interface Window {
    ethereum?: Eip1193Provider & { on?(event: string, cb: (...args: unknown[]) => void): void };
  }
}

export function browserProvider(): BrowserProvider {
  if (window.ethereum === undefined) throw new Error("MetaMask가 설치되어 있지 않습니다 (Chrome 확장 프로그램).");
  return new BrowserProvider(window.ethereum);
}

/** Asks MetaMask for the account and returns a signer; refuses another chain than `chainId` when given. */
export async function connectWallet(chainId?: number): Promise<JsonRpcSigner> {
  const provider = browserProvider();
  await provider.send("eth_requestAccounts", []);
  if (chainId !== undefined) {
    const current = Number((await provider.getNetwork()).chainId);
    if (current !== chainId) {
      try {
        await provider.send("wallet_switchEthereumChain", [{ chainId: `0x${chainId.toString(16)}` }]);
      } catch {
        throw new Error(`MetaMask 네트워크를 chainId ${chainId}로 바꿔 주세요 (현재 ${current}).`);
      }
    }
  }
  return browserProvider().getSigner();
}

/** Message when the MetaMask account is not the wallet linked to the signed-in account (null = same). */
export function walletMismatchMessage(current: string, linked: string): string | null {
  if (current.toLowerCase() === linked.toLowerCase()) return null;
  return `MetaMask의 현재 계정(${current})이 이 SlotIn 계정에 연결된 지갑(${linked})과 다릅니다. MetaMask에서 연결된 지갑으로 계정을 전환한 뒤 다시 시도하세요.`;
}

/** connectWallet + the linked-wallet check (for signatures and transactions of a signed-in user). */
export async function connectLinkedWallet(linked: string, chainId?: number): Promise<JsonRpcSigner> {
  const signer = await connectWallet(chainId);
  const mismatch = walletMismatchMessage(await signer.getAddress(), linked);
  if (mismatch) throw new Error(mismatch);
  return signer;
}
