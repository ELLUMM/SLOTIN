/**
 * Reads for the hiring-condition judgment (shared/matching/qualify.ts; DECISIONS.md §16 C). One reader per request:
 * it fixes one block, then reads each worker's CareerSBT and internal SlotIn career at most once at that block and
 * reuses them for every posting judged in the request (applicant lists, the worker's eligibility preview). Nothing
 * is kept after the request (§9-8). A failed read is UNAVAILABLE — never 0 credentials or 0 trades.
 * The internal career is read only when a posting uses the SlotIn condition.
 */
import { decodeMonths } from "../../../../shared/career/credential.js";
import { type Conditions, qualify, type QualificationResult, type SbtRead, type SlotinRead } from "../../../../shared/matching/qualify.js";
import { type CareerChain, CredentialStatus } from "../../chain/career.js";
import type { ChainSnapshot, HistoryChain } from "../../chain/history.js";
import type { Db } from "../../db/client.js";
import { workerCareerAt } from "../history/service.js";

export interface QualificationDeps {
  db: Db;
  career: CareerChain;
  /** absent only in tests without a chain: the SlotIn condition is then UNAVAILABLE and reads use "latest" */
  history?: HistoryChain;
  log: (message: string, error: unknown) => void;
}

/** Judgment with the block it was made at (null = latest, only without a history chain). */
export type Qualification = QualificationResult & { basis: { blockNumber: number; timestamp: string } | null; eligible: boolean };

type Credential = { tokenId: bigint; version: number; status: number; months: number[] } | null;

export class QualificationReader {
  private snapshot: Promise<ChainSnapshot | null> | null = null;
  private readonly sbts = new Map<string, Promise<Credential | "UNAVAILABLE">>();
  private readonly careers = new Map<string, Promise<Map<number, number> & { unverified?: number } | "UNAVAILABLE">>();
  /** counters for tests: chain reads actually made in this request */
  readonly reads = { snapshot: 0, sbt: 0, career: 0 };

  constructor(private readonly deps: QualificationDeps) {}

  /** The fixed block of this request (throws when it cannot be read). */
  private block(): Promise<ChainSnapshot | null> {
    if (this.snapshot === null) {
      this.reads.snapshot += 1;
      this.snapshot = this.deps.history === undefined ? Promise.resolve(null) : this.deps.history.snapshot();
    }
    return this.snapshot;
  }

  private sbt(wallet: string): Promise<Credential | "UNAVAILABLE"> {
    const key = wallet.toLowerCase();
    let p = this.sbts.get(key);
    if (p === undefined) {
      this.reads.sbt += 1;
      p = (async () => {
        try {
          const tag = (await this.block())?.blockNumber;
          const tokenId = await this.deps.career.tokenOf(wallet, tag);
          if (tokenId === 0n) return null;
          const c = await this.deps.career.credentialOf(tokenId, tag);
          return { tokenId, version: c.version, status: c.status, months: decodeMonths(c.months) };
        } catch (e) {
          this.deps.log("qualification: CareerSBT read failed", e);
          return "UNAVAILABLE" as const;
        }
      })();
      this.sbts.set(key, p);
    }
    return p;
  }

  private slotinCounts(wallet: string) {
    const key = wallet.toLowerCase();
    let p = this.careers.get(key);
    if (p === undefined) {
      this.reads.career += 1;
      p = (async () => {
        if (this.deps.history === undefined) return "UNAVAILABLE" as const;
        try {
          const snap = (await this.block())!;
          const { career } = await workerCareerAt({ db: this.deps.db, history: this.deps.history, recentLimit: 0 }, wallet, snap);
          const counts: Map<number, number> & { unverified?: number } = new Map(career.byCategory.map((c) => [c.workCategoryCode, c.count]));
          counts.unverified = career.unverified.length;
          return counts;
        } catch (e) {
          this.deps.log("qualification: SlotIn history read failed", e);
          return "UNAVAILABLE" as const;
        }
      })();
      this.careers.set(key, p);
    }
    return p;
  }

  /** Raw SBT view for the career summary (null = no credential). */
  async credential(wallet: string) {
    return this.sbt(wallet);
  }

  async basis(): Promise<Qualification["basis"]> {
    try {
      const s = await this.block();
      return s === null ? null : { blockNumber: s.blockNumber, timestamp: s.timestamp.toString() };
    } catch {
      return null;
    }
  }

  /** Judges `wallet` against the conditions of a posting in `category` (1..5). */
  async evaluate(wallet: string | null, conditions: Conditions, category: number): Promise<Qualification> {
    let sbtRead: SbtRead | null = null;
    let slotinRead: SlotinRead | null = null;
    if (wallet !== null) {
      const c = await this.sbt(wallet);
      sbtRead =
        c === "UNAVAILABLE"
          ? { state: "UNAVAILABLE" }
          : c === null
            ? { state: "OK", credential: "NONE", tokenId: null, version: null, months: 0 }
            : { state: "OK", credential: c.status === CredentialStatus.ACTIVE ? "ACTIVE" : "REVOKED", tokenId: c.tokenId.toString(), version: c.version, months: c.months[category - 1] ?? 0 };
      // the internal career is read only when the condition is used and the base eligibility can pass
      if (conditions.slotinCountMin > 0 && !(sbtRead.state === "OK" && sbtRead.credential !== "ACTIVE")) {
        const counts = await this.slotinCounts(wallet);
        slotinRead = counts === "UNAVAILABLE" ? { state: "UNAVAILABLE" } : { state: "OK", count: counts.get(category) ?? 0, unverifiedExcluded: counts.unverified ?? 0 };
      }
    }
    const r = qualify(conditions, sbtRead, slotinRead);
    return { ...r, eligible: r.verdict === "QUALIFIED", basis: await this.basis() };
  }
}
