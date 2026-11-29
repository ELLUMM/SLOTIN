/**
 * Read-only access to CareerSBT for the issuance flow (DECISIONS.md §15.6, §15.7). The backend never sends
 * CareerSBT transactions: the admin does with their own wallet. On-chain credential state is read on
 * request and never copied into the database (only the audit fields of an issuance are kept).
 */
import { Contract, type DeferredTopicFilter, type EventLog, Interface, type JsonRpcProvider, type Log } from "ethers";
import { blockRanges } from "../../../shared/history/aggregate.js";

export const CredentialStatus = { NONE: 0, ACTIVE: 1, REVOKED: 2 } as const;

export interface OnchainCredential {
  jsonHash: string;
  months: bigint;
  version: number;
  status: number;
  jsonCid: string;
}

/** A CredentialIssued / CredentialUpdated event (a version registered with a JSON hash). */
export interface Registration {
  txHash: string;
  blockNumber: number;
  tokenId: bigint;
  version: number;
  jsonHash: string;
}

/** A CredentialRevoked event (no reason: reasons are kept off-chain). actor = the admin (revoke) or the
 *  holder (revokeByHolder; the request signer when gas-sponsored). */
export interface Revocation {
  txHash: string;
  blockNumber: number;
  tokenId: bigint;
  version: number;
  actor: string;
}

export interface ReceiptInfo {
  status: number;
  blockNumber: number;
  confirmations: number;
  registrations: Registration[];
  revocations: Revocation[];
}

export interface CareerChain {
  readonly address: string;
  readonly chainId: number;
  readonly policyHash: string;
  owner(): Promise<string>;
  /** `blockTag` pins the read to one block (hiring-condition checks read everything at one block) */
  tokenOf(owner: string, blockTag?: number): Promise<bigint>;
  credentialOf(tokenId: bigint, blockTag?: number): Promise<OnchainCredential>;
  consentNonce(owner: string): Promise<bigint>;
  latestBlockTime(): Promise<bigint>;
  /** null while the transaction is unknown or pending */
  receipt(txHash: string): Promise<ReceiptInfo | null>;
  /** every registration of `owner`'s token since deployment (issue by owner, updates by token id) */
  registrations(owner: string): Promise<Registration[]>;
  /** every revocation of the token since deployment */
  revocations(tokenId: bigint): Promise<Revocation[]>;
}

/** CareerSBT event decoding, shared by the ethers implementation and tests. */
export function decodeRegistrations(iface: Interface, address: string, logs: readonly Pick<Log, "address" | "topics" | "data" | "transactionHash" | "blockNumber">[]): Registration[] {
  const out: Registration[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    let parsed;
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (parsed === null || (parsed.name !== "CredentialIssued" && parsed.name !== "CredentialUpdated")) continue;
    out.push({
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      tokenId: parsed.args.tokenId as bigint,
      version: Number(parsed.args.version),
      jsonHash: (parsed.args.jsonHash as string).toLowerCase(),
    });
  }
  return out;
}

export function decodeRevocations(iface: Interface, address: string, logs: readonly Pick<Log, "address" | "topics" | "data" | "transactionHash" | "blockNumber">[]): Revocation[] {
  const out: Revocation[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    let parsed;
    try {
      parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (parsed === null || parsed.name !== "CredentialRevoked") continue;
    out.push({ txHash: log.transactionHash, blockNumber: log.blockNumber, tokenId: parsed.args.tokenId as bigint, version: Number(parsed.args.version), actor: parsed.args.actor as string });
  }
  return out;
}

export function ethersCareerChain(opts: {
  provider: JsonRpcProvider;
  address: string;
  abi: unknown[];
  chainId: number;
  policyHash: string;
  deployBlock: number;
  /** eth_getLogs block range per request (LOG_CHUNK_BLOCKS; 0 or unset = one request from the deployment block) */
  logChunkBlocks?: number;
}): CareerChain {
  const iface = new Interface(opts.abi as never);
  const sbt = new Contract(opts.address, iface, opts.provider);
  /** latest block number from the node itself (not the provider's cached value) */
  const latestBlock = async () => Number(await opts.provider.send("eth_blockNumber", []));
  /**
   * Events of `filter` from the deployment block to `toBlock` (one fixed block per lookup), read in consecutive,
   * non-overlapping ranges of at most `logChunkBlocks` blocks (shared blockRanges): every block of
   * [deployBlock, toBlock] is read exactly once, so no event is missed or returned twice. Ranges are read in
   * ascending order and each range comes back in chain order, so the result is in chain order as before.
   * Public RPCs cap the range of one eth_getLogs request (e.g. 50,000 blocks); errors are not caught here.
   */
  const eventsSinceDeploy = async (filter: DeferredTopicFilter, toBlock: number): Promise<(EventLog | Log)[]> => {
    const out: (EventLog | Log)[] = [];
    for (const [from, to] of blockRanges(opts.deployBlock, toBlock, opts.logChunkBlocks ?? 0)) out.push(...(await sbt.queryFilter(filter, from, to)));
    return out;
  };
  const call = <T>(name: string, ...args: unknown[]) => sbt.getFunction(name)(...args) as Promise<T>;
  return {
    address: opts.address,
    chainId: opts.chainId,
    policyHash: opts.policyHash,
    owner: () => call<string>("owner"),
    tokenOf: (owner, blockTag) => (blockTag === undefined ? call<bigint>("tokenOf", owner) : call<bigint>("tokenOf", owner, { blockTag })),
    async credentialOf(tokenId, blockTag) {
      type Raw = { jsonHash: string; months: bigint; version: bigint; status: bigint; jsonCid: string };
      const c = await (blockTag === undefined ? call<Raw>("credentialOf", tokenId) : call<Raw>("credentialOf", tokenId, { blockTag }));
      return { jsonHash: c.jsonHash.toLowerCase(), months: c.months, version: Number(c.version), status: Number(c.status), jsonCid: c.jsonCid };
    },
    consentNonce: (owner) => call<bigint>("consentNonce", owner),
    async latestBlockTime() {
      const block = await opts.provider.getBlock("latest");
      if (block === null) throw new Error("no latest block");
      return BigInt(block.timestamp);
    },
    async receipt(txHash) {
      const r = await opts.provider.getTransactionReceipt(txHash);
      if (r === null) return null;
      // receipt.confirmations() uses the provider's cached block number and can report 0 for a block that
      // was just mined: read the latest block number from the node itself
      const latest = await latestBlock();
      return {
        status: r.status ?? 0,
        blockNumber: r.blockNumber,
        confirmations: latest - r.blockNumber + 1,
        registrations: decodeRegistrations(iface, opts.address, r.logs),
        revocations: decodeRevocations(iface, opts.address, r.logs),
      };
    },
    async registrations(owner) {
      const toBlock = await latestBlock(); // both lookups read up to the same block
      const issued = await eventsSinceDeploy(sbt.filters.CredentialIssued(null, owner), toBlock);
      const out = decodeRegistrations(iface, opts.address, issued);
      if (out.length === 0) return out;
      const updated = await eventsSinceDeploy(sbt.filters.CredentialUpdated(out[0].tokenId), toBlock);
      return [...out, ...decodeRegistrations(iface, opts.address, updated)];
    },
    async revocations(tokenId) {
      return decodeRevocations(iface, opts.address, await eventsSinceDeploy(sbt.filters.CredentialRevoked(tokenId), await latestBlock()));
    },
  };
}
