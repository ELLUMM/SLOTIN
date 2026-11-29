/**
 * Read-only chain access for trade history, internal career and certificates (DECISIONS.md §9-2, §9-3, §9-7;
 * IMPLEMENTATION_PLAN B). Every request first fixes one block (snapshot) and reads events and job state at that
 * block only. Logs are read from the JobEscrow deployment block in ranges of at most `logChunkBlocks` blocks
 * (0 = one request; Sepolia default 2000, LOG_CHUNK_BLOCKS). Nothing is stored or cached between requests.
 */
import { Contract, getAddress, Interface, isError, type JsonRpcProvider, toBeHex, type TypedDataDomain, zeroPadValue } from "ethers";
import { blockRanges } from "../../../shared/history/aggregate.js";
import { type EscrowEvent, type EscrowEventName, JOB_EVENT_NAMES, JOB_STATUSES, COMPLETION_TYPES, SETTLEMENT_OUTCOMES, toEscrowEvent } from "../../../shared/history/events.js";

export interface ChainSnapshot {
  blockNumber: number;
  timestamp: bigint;
}

export interface EscrowEventQuery {
  names: readonly EscrowEventName[];
  /** OR over job ids (topic 1) */
  jobIds?: readonly string[];
  /** indexed employer / worker argument (events without it are not allowed in `names`) */
  employer?: string;
  worker?: string;
}

export interface RawLog {
  address: string;
  topics: readonly string[];
  data: string;
  index: number;
}

export interface ChainTx {
  hash: string;
  from: string;
  to: string | null;
  data: string;
  blockNumber: number;
}

/** getJob(jobId) at a block, all values as strings (enums by name). */
export interface JobAt {
  employer: string;
  worker: string;
  status: string;
  completionType: string;
  workCategoryCode: number;
  wage: string;
  workStart: string;
  workEnd: string;
  termsHash: string;
  offerNonce: number;
  cancelRequester: string;
  cancelNonce: string;
  proposer: string;
  settlementNonce: string;
  proposedOutcome: string;
}

export interface HistoryChain {
  readonly chainId: number;
  readonly escrow: string;
  readonly token: string;
  readonly forwarder: string;
  readonly deployBlock: number;
  readonly escrowIface: Interface;
  readonly tokenIface: Interface;
  snapshot(): Promise<ChainSnapshot>;
  /** decoded job events of JobEscrow in [deployBlock, toBlock] */
  escrowEvents(q: EscrowEventQuery, toBlock: number): Promise<EscrowEvent[]>;
  jobAt(jobId: string, blockTag: number): Promise<JobAt>;
  blockTime(blockNumber: number): Promise<bigint>;
  transaction(hash: string): Promise<ChainTx>;
  receipt(hash: string): Promise<{ status: number; blockNumber: number; logs: RawLog[] }>;
  /** the forwarder's EIP-712 domain (eip712Domain()) at a block */
  forwarderDomain(blockTag: number): Promise<TypedDataDomain>;
  /**
   * target.isTrustedForwarder(forwarder) at a block. false when the target reverts or returns no valid answer
   * (like the forwarder's own check); node errors (unreachable, historical state unavailable) are thrown.
   */
  isTrustedForwarder(target: string, blockTag: number): Promise<boolean>;
}

const JOB_ID_CHUNK = 100;

/** Topic position (1..3) of the indexed argument `name` of an event, or null. */
function topicPosition(iface: Interface, event: string, name: string): number | null {
  const f = iface.getEvent(event);
  if (f === null) throw new Error(`unknown event ${event}`);
  const indexed = f.inputs.filter((i) => i.indexed);
  const i = indexed.findIndex((x) => x.name === name);
  return i < 0 ? null : i + 1;
}

export function ethersHistoryChain(opts: {
  provider: JsonRpcProvider;
  chainId: number;
  deployBlock: number;
  escrow: { address: string; abi: unknown[] };
  token: { address: string; abi: unknown[] };
  forwarder: string;
  logChunkBlocks: number;
}): HistoryChain {
  const { provider } = opts;
  const escrowIface = new Interface(opts.escrow.abi as never);
  const tokenIface = new Interface(opts.token.abi as never);
  const escrow = new Contract(opts.escrow.address, escrowIface, provider);
  const forwarder = new Contract(opts.forwarder, ["function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)"], provider);
  const trustIface = new Interface(["function isTrustedForwarder(address forwarder) view returns (bool)"]);
  const addressTopic = (a: string) => zeroPadValue(getAddress(a), 32).toLowerCase();

  type EscrowLog = RawLog & { blockNumber: number; transactionHash: string };
  async function getLogs(topics: (string | string[] | null)[], toBlock: number): Promise<EscrowLog[]> {
    const out: EscrowLog[] = [];
    for (const [fromBlock, to] of blockRanges(opts.deployBlock, toBlock, opts.logChunkBlocks)) {
      const logs = await provider.getLogs({ address: opts.escrow.address, topics, fromBlock, toBlock: to });
      for (const l of logs) out.push({ address: l.address, topics: l.topics, data: l.data, index: l.index, blockNumber: l.blockNumber, transactionHash: l.transactionHash });
    }
    return out;
  }

  return {
    chainId: opts.chainId,
    escrow: getAddress(opts.escrow.address),
    token: getAddress(opts.token.address),
    forwarder: getAddress(opts.forwarder),
    deployBlock: opts.deployBlock,
    escrowIface,
    tokenIface,
    async snapshot() {
      const b = await provider.getBlock("latest");
      if (b === null) throw new Error("no latest block");
      return { blockNumber: b.number, timestamp: BigInt(b.timestamp) };
    },
    async escrowEvents(q, toBlock) {
      const events: EscrowEvent[] = [];
      const idChunks: (string[] | null)[] = q.jobIds === undefined ? [null] : [];
      if (q.jobIds !== undefined) for (let i = 0; i < q.jobIds.length; i += JOB_ID_CHUNK) idChunks.push(q.jobIds.slice(i, i + JOB_ID_CHUNK).map((id) => toBeHex(BigInt(id), 32)));
      for (const name of q.names) {
        if (!JOB_EVENT_NAMES.includes(name)) throw new Error(`not a job event: ${name}`);
        const topics: (string | string[] | null)[] = [escrowIface.getEvent(name)!.topicHash, null, null, null];
        for (const [key, value] of [["employer", q.employer], ["worker", q.worker]] as const) {
          if (value === undefined) continue;
          const pos = topicPosition(escrowIface, name, key);
          if (pos === null) throw new Error(`${name} has no indexed ${key}`);
          topics[pos] = addressTopic(value);
        }
        for (const ids of idChunks) {
          if (ids !== null) topics[1] = ids;
          // trailing wildcards dropped: some nodes skip logs with fewer topics than the filter
          const filter = [...topics];
          while (filter.length > 1 && filter.at(-1) === null) filter.pop();
          for (const l of await getLogs(filter, toBlock)) {
            const parsed = escrowIface.parseLog({ topics: [...l.topics], data: l.data });
            if (parsed === null || parsed.name !== name) continue;
            events.push(toEscrowEvent(name, parsed.args.toObject(), { blockNumber: l.blockNumber, logIndex: l.index, txHash: l.transactionHash }));
          }
        }
      }
      return events;
    },
    async jobAt(jobId, blockTag) {
      const j = await escrow.getFunction("getJob")(BigInt(jobId), { blockTag });
      return {
        employer: j.employer,
        worker: j.worker,
        status: JOB_STATUSES[Number(j.status)] ?? String(j.status),
        completionType: COMPLETION_TYPES[Number(j.completionType)] ?? String(j.completionType),
        workCategoryCode: Number(j.workCategoryCode),
        wage: j.wage.toString(),
        workStart: j.workStart.toString(),
        workEnd: j.workEnd.toString(),
        termsHash: (j.termsHash as string).toLowerCase(),
        offerNonce: Number(j.offerNonce),
        cancelRequester: j.cancelRequester,
        cancelNonce: j.cancelNonce.toString(),
        proposer: j.proposer,
        settlementNonce: j.settlementNonce.toString(),
        proposedOutcome: SETTLEMENT_OUTCOMES[Number(j.proposedOutcome)] ?? String(j.proposedOutcome),
      };
    },
    async blockTime(blockNumber) {
      const b = await provider.getBlock(blockNumber);
      if (b === null) throw new Error(`no block ${blockNumber}`);
      return BigInt(b.timestamp);
    },
    async transaction(hash) {
      const t = await provider.getTransaction(hash);
      if (t === null || t.blockNumber === null) throw new Error(`transaction ${hash} not found`);
      return { hash: t.hash.toLowerCase(), from: getAddress(t.from), to: t.to === null ? null : getAddress(t.to), data: t.data, blockNumber: t.blockNumber };
    },
    async receipt(hash) {
      const r = await provider.getTransactionReceipt(hash);
      if (r === null) throw new Error(`receipt ${hash} not found`);
      return { status: r.status ?? 0, blockNumber: r.blockNumber, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, index: l.index })) };
    },
    async forwarderDomain(blockTag) {
      const d = await forwarder.getFunction("eip712Domain")({ blockTag });
      return { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: getAddress(d.verifyingContract) };
    },
    async isTrustedForwarder(target, blockTag) {
      try {
        const out = await provider.call({ to: target, data: trustIface.encodeFunctionData("isTrustedForwarder", [opts.forwarder]), blockTag });
        const [ok] = trustIface.decodeFunctionResult("isTrustedForwarder", out);
        return ok === true;
      } catch (e) {
        // the contract's answer: a revert or a non-boolean / empty return (e.g. not a contract) = not trusted,
        // as in ERC2771Forwarder._isTrustedByTarget. A node failure is not an answer: thrown to the caller.
        if (isError(e, "CALL_EXCEPTION") || isError(e, "BAD_DATA")) return false;
        throw e;
      }
    },
  };
}

/** True for a node's refusal to serve state of an old block (non-archive / pruned node), e.g. a public RPC. */
export function isHistoricalStateUnavailable(e: unknown): boolean {
  const text = [(e as { message?: string })?.message, (e as { info?: { error?: { message?: string } } })?.info?.error?.message, (e as { error?: { message?: string } })?.error?.message]
    .filter((x): x is string => typeof x === "string")
    .join(" ");
  return /archive|missing trie node|historical state|state (is )?not available|pruned/i.test(text);
}
