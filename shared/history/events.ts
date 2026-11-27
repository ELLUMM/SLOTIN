/**
 * JobEscrow job events as the history module uses them (DECISIONS.md §9-2, §9-3, §9-7; IMPLEMENTATION_PLAN B).
 * Source-only, no ethers: the caller decodes logs and passes the named arguments in.
 *
 * Every event carries the account the contract recorded as the one who acted (`actor`): the event field
 * filled from _msgSender() — the signer of a relayed request or the direct caller, never tx.from (§9-9).
 */
export const JOB_STATUSES = ["NONE", "FUNDED", "OFFERED", "HIRED", "DISPUTED", "PAID", "CANCELLED", "REFUNDED"] as const;
export const COMPLETION_TYPES = ["NONE", "NORMAL", "TIMEOUT", "DISPUTE_PAID", "DISPUTE_REFUNDED", "CANCELLED_BY_EMPLOYER", "EXPIRED", "CANCELLED_MUTUAL"] as const;
export const SETTLEMENT_OUTCOMES = ["NONE", "PAY_WORKER", "REFUND_EMPLOYER"] as const;
export type CompletionType = (typeof COMPLETION_TYPES)[number];

/** Job events and the argument holding the acting account (_msgSender() in the contract). */
export const ACTOR_FIELD = {
  JobCreated: "employer",
  WorkerOffered: "employer",
  OfferWithdrawn: "employer",
  OfferRejected: "worker",
  WorkerHired: "worker",
  CancellationRequested: "requester",
  CancellationRejected: "rejecter",
  DisputeRaised: "employer",
  SettlementProposed: "proposer",
  SettlementRejected: "rejecter",
  SettlementWithdrawn: "proposer",
  JobFinalized: "actor",
} as const;
export type EscrowEventName = keyof typeof ACTOR_FIELD;
export const JOB_EVENT_NAMES = Object.keys(ACTOR_FIELD) as EscrowEventName[];

/** One job event; all values are strings (addresses checksummed by the caller, numbers in decimal, enums by name). */
export interface EscrowEvent {
  name: EscrowEventName;
  jobId: string;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  actor: string;
  args: Record<string, string>;
}

const ENUM_ARGS: Record<string, readonly string[]> = { status: JOB_STATUSES, completionType: COMPLETION_TYPES, outcome: SETTLEMENT_OUTCOMES };

/** Builds an EscrowEvent from decoded named arguments (enums -> names, numbers -> decimal strings). */
export function toEscrowEvent(name: EscrowEventName, args: Record<string, unknown>, meta: { blockNumber: number; logIndex: number; txHash: string }): EscrowEvent {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) {
    if (/^[0-9]+$/.test(k)) continue; // positional duplicates of ethers' Result
    const names = ENUM_ARGS[k];
    out[k] = names !== undefined ? (names[Number(v)] ?? String(v)) : typeof v === "string" ? (k === "termsHash" ? v.toLowerCase() : v) : String(v);
  }
  return { name, jobId: out.jobId!, blockNumber: meta.blockNumber, logIndex: meta.logIndex, txHash: meta.txHash.toLowerCase(), actor: out[ACTOR_FIELD[name]]!, args: out };
}

/** Chain order: block, then position in the block. */
export const byChainOrder = (a: Pick<EscrowEvent, "blockNumber" | "logIndex">, b: Pick<EscrowEvent, "blockNumber" | "logIndex">) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;

export const sameAddress = (a: string | null | undefined, b: string | null | undefined) => a != null && b != null && a.toLowerCase() === b.toLowerCase();
