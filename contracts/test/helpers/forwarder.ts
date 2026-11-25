import type { BaseContract, TypedDataDomain } from "ethers";
import { type deployEscrowFixture, ethers, networkHelpers } from "./jobEscrow.js";

type ForwarderLike = Awaited<ReturnType<typeof deployEscrowFixture>>["forwarder"];

/** Default validity of a signed request (policy: 10 minutes; configurable in backend/frontend later). */
export const SIGNATURE_TTL = 600n;

/** Gas the signer allows for the forwarded call (part of the signed request). */
export const REQUEST_GAS = 500_000n;

/**
 * EIP-712 type of OpenZeppelin 5.6.1 ERC2771Forwarder:
 * ForwardRequest(address from,address to,uint256 value,uint256 gas,uint256 nonce,uint48 deadline,bytes data)
 * `nonce` is not part of ForwardRequestData: the forwarder takes it from its own storage (nonces(from)).
 */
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

/** Anything that can sign EIP-712 data: Hardhat signers and plain (zero-ETH) wallets. */
export interface TypedDataSigner {
  getAddress(): Promise<string>;
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, { name: string; type: string }[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
}

/** The forwarder's EIP-712 domain as reported on-chain (ERC-5267). */
export async function domainOf(forwarder: ForwarderLike): Promise<TypedDataDomain> {
  const d = await forwarder.eip712Domain();
  return { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: d.verifyingContract };
}

export interface ForwardRequestData {
  from: string;
  to: string;
  value: bigint;
  gas: bigint;
  deadline: bigint;
  data: string;
  signature: string;
}

export interface SignOptions {
  value?: bigint;
  gas?: bigint;
  deadline?: bigint;
  /** Forwarder nonce to sign; defaults to the current on-chain nonce of the signer. */
  nonce?: bigint;
  /** Overrides the signed `from` (to test signer/from mismatch). */
  from?: string;
  /** Overrides the EIP-712 domain (to test cross-chain / cross-forwarder replay). */
  domain?: TypedDataDomain;
}

/** Signs a forward request for `to` + `data` with the signer's key (EIP-712, eth_signTypedData_v4 equivalent). */
export async function signRequest(
  signer: TypedDataSigner,
  forwarder: ForwarderLike,
  to: string,
  data: string,
  opts: SignOptions = {},
): Promise<ForwardRequestData> {
  const signerAddress = await signer.getAddress();
  const from = opts.from ?? signerAddress;
  const message = {
    from,
    to,
    value: opts.value ?? 0n,
    gas: opts.gas ?? REQUEST_GAS,
    nonce: opts.nonce ?? (await forwarder.nonces(from)),
    deadline: opts.deadline ?? BigInt(await networkHelpers.time.latest()) + SIGNATURE_TTL,
    data,
  };
  const signature = await signer.signTypedData(opts.domain ?? (await domainOf(forwarder)), FORWARD_REQUEST_TYPES, message);
  return { from, to, value: message.value, gas: message.gas, deadline: message.deadline, data, signature };
}

/** Encodes `fn(args)` on `target` and signs it as a forward request. */
export async function signCall(
  signer: TypedDataSigner,
  forwarder: ForwarderLike,
  target: BaseContract,
  fn: string,
  args: unknown[],
  opts: SignOptions = {},
) {
  const data = target.interface.encodeFunctionData(fn, args);
  return signRequest(signer, forwarder, await target.getAddress(), data, opts);
}

/** A fresh wallet with no ETH, connected to the in-process network. */
export function zeroEthWallet() {
  return ethers.Wallet.createRandom().connect(ethers.provider);
}

/**
 * Simulates the inner call exactly as the forwarder makes it (calldata + 20-byte signer suffix, from the
 * forwarder address) and returns the decoded custom error name, or "ok". Used to diagnose a failed
 * relay: ERC2771Forwarder.execute only reports Errors.FailedCall and does not bubble the inner reason.
 */
export async function innerRevert(target: BaseContract, forwarderAddress: string, request: ForwardRequestData) {
  try {
    await ethers.provider.call({
      to: request.to,
      from: forwarderAddress,
      data: ethers.concat([request.data, request.from]),
    });
    return "ok";
  } catch (e) {
    const data = (e as { data?: string }).data;
    if (data === undefined) throw e;
    return target.interface.parseError(data)?.name ?? data;
  }
}
