/**
 * Chain side of gas sponsoring (DECISIONS.md §9-9, §16 F): the unmodified OpenZeppelin ERC2771Forwarder and
 * the relayer account. Only `execute` is used (never executeBatch). Nothing here decides policy; it reads,
 * simulates and sends exactly what the relay module asks for.
 *
 *   localhost: the relayer is an unlocked node account (eth_sendTransaction, no key anywhere)
 *   sepolia:   a dedicated gas-only private key (Wallet), never logged
 */
import {
  Contract,
  getAddress,
  Interface,
  type JsonRpcProvider,
  type Signer,
  type TypedDataDomain,
  TypedDataEncoder,
  verifyTypedData,
  Wallet,
} from "ethers";
import type { Relayer } from "../config/env.js";

/** EIP-712 type of OpenZeppelin 5.6.1 ERC2771Forwarder (nonce from the forwarder's storage). */
export const FORWARD_REQUEST_TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
};

/** ForwardRequestData as signed by the user (the nonce is not part of it). */
export interface ForwardRequest {
  from: string;
  to: string;
  value: bigint;
  gas: bigint;
  deadline: bigint;
  data: string;
  signature: string;
}

export interface RelayReceipt {
  status: number;
  blockNumber: number;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  /** ExecutedForwardRequest of the forwarder in this transaction (signer, nonce, success) */
  executed: { signer: string; nonce: bigint; success: boolean }[];
}

export type Simulation = { ok: true; gas: bigint } | { ok: false; reason: string };

export interface RelayNetwork {
  readonly forwarder: string;
  readonly chainId: number;
  readonly domain: TypedDataDomain;
  readonly relayer: string;
  nonce(from: string): Promise<bigint>;
  /** Forwarder.verify(request): signature of `from` at the current nonce, not expired, trusted target */
  verify(req: ForwardRequest): Promise<boolean>;
  latestBlockTime(): Promise<bigint>;
  /** estimateGas of execute(request) from the relayer; on failure the inner custom error, decoded */
  simulate(req: ForwardRequest, decode: (to: string, data: string) => string | null): Promise<Simulation>;
  feeData(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  relayerBalance(): Promise<bigint>;
  /** sends execute(request) from the relayer; returns the transaction hash */
  send(req: ForwardRequest, tx: { gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<string>;
  /** waits up to `timeoutMs` for the receipt; null when none appeared in time */
  waitReceipt(txHash: string, timeoutMs: number): Promise<RelayReceipt | null>;
  receipt(txHash: string): Promise<RelayReceipt | null>;
}

/** EIP-712 digest of the request at `nonce` (RelayRequest.requestDigest). */
export function requestDigest(domain: TypedDataDomain, req: ForwardRequest, nonce: bigint): string {
  return TypedDataEncoder.hash(domain, FORWARD_REQUEST_TYPES, message(req, nonce)).toLowerCase();
}

/** Address that signed the request at `nonce` (null when the signature does not parse). */
export function recoverSigner(domain: TypedDataDomain, req: ForwardRequest, nonce: bigint): string | null {
  try {
    return getAddress(verifyTypedData(domain, FORWARD_REQUEST_TYPES, message(req, nonce), req.signature));
  } catch {
    return null;
  }
}

const message = (req: ForwardRequest, nonce: bigint) => ({ from: req.from, to: req.to, value: req.value, gas: req.gas, nonce, deadline: req.deadline, data: req.data });

const FORWARDER_ABI = [
  "function nonces(address owner) view returns (uint256)",
  "function verify((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) view returns (bool)",
  "function execute((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) payable",
  "event ExecutedForwardRequest(address indexed signer, uint256 nonce, bool success)",
  "error ERC2771ForwarderInvalidSigner(address signer, address from)",
  "error ERC2771ForwarderMismatchedValue(uint256 requestedValue, uint256 msgValue)",
  "error ERC2771ForwarderExpiredRequest(uint48 deadline)",
  "error ERC2771UntrustfulTarget(address target, address forwarder)",
  "error InvalidAccountNonce(address account, uint256 currentNonce)",
  "error FailedCall()",
];
export const forwarderIface = new Interface(FORWARDER_ABI);

const tuple = (r: ForwardRequest) => [r.from, r.to, r.value, r.gas, r.deadline, r.data, r.signature];

export async function ethersRelayNetwork(opts: {
  provider: JsonRpcProvider;
  forwarder: string;
  chainId: number;
  domain: { name: string; version: string };
  relayer: Relayer;
}): Promise<RelayNetwork> {
  const { provider } = opts;
  const fwd = new Contract(opts.forwarder, forwarderIface, provider);
  let signer: Signer;
  if (opts.relayer.kind === "private-key") signer = new Wallet(opts.relayer.privateKey, provider);
  else {
    const accounts: string[] = await provider.send("eth_accounts", []);
    signer = await provider.getSigner(getAddress(accounts[opts.relayer.index]));
  }
  const relayer = await signer.getAddress();
  const domain: TypedDataDomain = { name: opts.domain.name, version: opts.domain.version, chainId: opts.chainId, verifyingContract: opts.forwarder };

  const toReceipt = (r: Awaited<ReturnType<JsonRpcProvider["getTransactionReceipt"]>>): RelayReceipt | null => {
    if (r === null) return null;
    const executed = [];
    for (const log of r.logs) {
      if (log.address.toLowerCase() !== opts.forwarder.toLowerCase()) continue;
      const p = forwarderIface.parseLog({ topics: [...log.topics], data: log.data });
      if (p?.name === "ExecutedForwardRequest") executed.push({ signer: getAddress(p.args.signer as string), nonce: p.args.nonce as bigint, success: p.args.success as boolean });
    }
    return { status: r.status ?? 0, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.gasPrice, executed };
  };

  return {
    forwarder: opts.forwarder,
    chainId: opts.chainId,
    domain,
    relayer,
    nonce: (from) => fwd.getFunction("nonces")(from) as Promise<bigint>,
    verify: (req) => fwd.getFunction("verify")(tuple(req)) as Promise<boolean>,
    async latestBlockTime() {
      const b = await provider.getBlock("latest");
      if (b === null) throw new Error("no latest block");
      return BigInt(b.timestamp);
    },
    async simulate(req, decode) {
      try {
        const gas = await provider.estimateGas({ from: relayer, to: opts.forwarder, data: forwarderIface.encodeFunctionData("execute", [tuple(req)]) });
        return { ok: true, gas };
      } catch (outer) {
        // the forwarder's own refusal (expired at the next block's time, signer, target, value) comes first
        const odata = (outer as { data?: string }).data ?? (outer as { info?: { error?: { data?: string } } }).info?.error?.data;
        if (odata) {
          try {
            const fe = forwarderIface.parseError(odata);
            if (fe !== null && fe.name !== "FailedCall") return { ok: false, reason: `${fe.name}(${fe.args.map(String).join(", ")})` };
          } catch {
            /* not a forwarder error */
          }
        }
        // execute only reports FailedCall for the inner call: replay it as the forwarder makes it (calldata + signer)
        try {
          await provider.call({ from: opts.forwarder, to: req.to, data: req.data + req.from.slice(2).toLowerCase() });
          return { ok: false, reason: "execute would fail (forwarder check)" };
        } catch (e) {
          const data = (e as { data?: string }).data ?? (e as { info?: { error?: { data?: string } } }).info?.error?.data;
          return { ok: false, reason: (data && decode(req.to, data)) || "execute would fail" };
        }
      }
    },
    async feeData() {
      const f = await provider.getFeeData();
      if (f.maxFeePerGas === null || f.maxPriorityFeePerGas === null) throw new Error("the network reports no EIP-1559 fee data");
      return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
    },
    relayerBalance: () => provider.getBalance(relayer),
    async send(req, tx) {
      const sent = await signer.sendTransaction({
        to: opts.forwarder,
        data: forwarderIface.encodeFunctionData("execute", [tuple(req)]),
        value: 0n,
        gasLimit: tx.gasLimit,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        type: 2,
      });
      return sent.hash.toLowerCase();
    },
    async waitReceipt(txHash, timeoutMs) {
      try {
        return toReceipt(await provider.waitForTransaction(txHash, 1, timeoutMs));
      } catch {
        return toReceipt(await provider.getTransactionReceipt(txHash));
      }
    },
    async receipt(txHash) {
      return toReceipt(await provider.getTransactionReceipt(txHash));
    },
  };
}
