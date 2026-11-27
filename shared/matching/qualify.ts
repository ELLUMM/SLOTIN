/**
 * Hiring-condition judgment (DECISIONS.md §9-6, §16 C; IMPLEMENTATION_PLAN C1). Pure: the caller reads the chain
 * and passes what it read — or that the read failed. Shared by the backend (apply, applicant list, hire check,
 * sponsored hireWorker) and the screens.
 *
 *   1. Base eligibility: the worker's CareerSBT is ACTIVE. Always verified first; a revoked / missing / invalid
 *      credential is never qualified, whatever the career conditions say; an unreadable one is UNVERIFIABLE.
 *   2. Career conditions on top, from the hashed posting terms:
 *        external  = SBT months in the posting's category    >= externalMonthsMin
 *        internal  = SlotIn recognized trades in the category >= slotinCountMin  (B2 rules: settled trades)
 *      0 = the condition is not used. Both 0 = the base eligibility alone. AND: every used condition;
 *      OR: at least one used condition (with one used condition, just that one).
 *   3. Outcomes: QUALIFIED / NOT_QUALIFIED / UNVERIFIABLE. A failed read is never "0" or "not met": it makes its
 *      condition UNKNOWN. AND fails on any certain miss, else UNKNOWN -> UNVERIFIABLE. OR passes on any certain
 *      hit, else UNKNOWN -> UNVERIFIABLE. Only QUALIFIED allows applying or hiring.
 * The recent-work period is never a condition (display only).
 */
export type Combine = "AND" | "OR";

export interface Conditions {
  externalMonthsMin: number;
  slotinCountMin: number;
  combine: Combine;
}

/** What was read about the worker (state UNAVAILABLE = the read failed, value unknown). */
export type SbtRead =
  | { state: "OK"; credential: "NONE" | "ACTIVE" | "REVOKED"; tokenId: string | null; version: number | null; months: number }
  | { state: "UNAVAILABLE" };
export type SlotinRead = { state: "OK"; count: number; unverifiedExcluded: number } | { state: "UNAVAILABLE" };

export type ConditionStatus = "MET" | "NOT_MET" | "UNKNOWN" | "NOT_USED";
export type Verdict = "QUALIFIED" | "NOT_QUALIFIED" | "UNVERIFIABLE";
export type QualificationReason =
  | "NO_WALLET"
  | "NO_CREDENTIAL"
  | "CREDENTIAL_REVOKED"
  | "NOT_ENOUGH_MONTHS"
  | "NOT_ENOUGH_SLOTIN"
  | "CONDITIONS_NOT_MET"
  | "CHAIN_UNAVAILABLE";

export interface QualificationResult {
  verdict: Verdict;
  /** null when QUALIFIED */
  reason: QualificationReason | null;
  combine: Combine;
  base: { status: "MET" | "NOT_MET" | "UNKNOWN"; credential: "NONE" | "ACTIVE" | "REVOKED" | null };
  /** SBT months in the posting's category (aggregate only) */
  external: { status: ConditionStatus; required: number; value: number | null };
  /** SlotIn settled trades in the posting's category (aggregate only; never job ids or hashes) */
  slotin: { status: ConditionStatus; required: number; value: number | null; unverifiedExcluded: number | null };
}

function judge(required: number, read: { ok: boolean; value: number | null }): ConditionStatus {
  if (required === 0) return "NOT_USED";
  if (!read.ok || read.value === null) return "UNKNOWN";
  return read.value >= required ? "MET" : "NOT_MET";
}

export function qualify(c: Conditions, sbt: SbtRead | null, slotin: SlotinRead | null): QualificationResult {
  const external = { required: c.externalMonthsMin, value: sbt?.state === "OK" ? sbt.months : null };
  const internal = { required: c.slotinCountMin, value: slotin?.state === "OK" ? slotin.count : null, unverifiedExcluded: slotin?.state === "OK" ? slotin.unverifiedExcluded : null };
  const result = (verdict: Verdict, reason: QualificationReason | null, base: QualificationResult["base"], es: ConditionStatus, ss: ConditionStatus): QualificationResult => ({
    verdict,
    reason,
    combine: c.combine,
    base,
    external: { status: es, ...external },
    slotin: { status: ss, ...internal },
  });
  // no linked wallet: nothing can be read; a certain miss
  if (sbt === null) return result("NOT_QUALIFIED", "NO_WALLET", { status: "NOT_MET", credential: null }, c.externalMonthsMin === 0 ? "NOT_USED" : "UNKNOWN", c.slotinCountMin === 0 ? "NOT_USED" : "UNKNOWN");
  const es = judge(c.externalMonthsMin, { ok: sbt.state === "OK", value: external.value });
  const ss = judge(c.slotinCountMin, { ok: slotin?.state === "OK", value: internal.value });
  // 1. base eligibility (always verified)
  if (sbt.state === "UNAVAILABLE") return result("UNVERIFIABLE", "CHAIN_UNAVAILABLE", { status: "UNKNOWN", credential: null }, es, ss);
  if (sbt.credential !== "ACTIVE") {
    const reason = sbt.credential === "NONE" ? "NO_CREDENTIAL" : "CREDENTIAL_REVOKED";
    return result("NOT_QUALIFIED", reason, { status: "NOT_MET", credential: sbt.credential }, es, ss);
  }
  const base = { status: "MET" as const, credential: "ACTIVE" as const };
  // 2. career conditions
  const used = [es, ss].filter((s) => s !== "NOT_USED");
  if (used.length === 0) return result("QUALIFIED", null, base, es, ss);
  const missReason = (): QualificationReason => (c.combine === "OR" && used.length > 1 ? "CONDITIONS_NOT_MET" : es === "NOT_MET" ? "NOT_ENOUGH_MONTHS" : "NOT_ENOUGH_SLOTIN");
  if (c.combine === "AND") {
    if (used.includes("NOT_MET")) return result("NOT_QUALIFIED", missReason(), base, es, ss);
    if (used.includes("UNKNOWN")) return result("UNVERIFIABLE", "CHAIN_UNAVAILABLE", base, es, ss);
    return result("QUALIFIED", null, base, es, ss);
  }
  if (used.includes("MET")) return result("QUALIFIED", null, base, es, ss);
  if (used.includes("UNKNOWN")) return result("UNVERIFIABLE", "CHAIN_UNAVAILABLE", base, es, ss);
  return result("NOT_QUALIFIED", missReason(), base, es, ss);
}

/** Conditions of hashed terms (qualification strings of the canonical document). */
export function conditionsOf(q: { externalMonthsMin: string; slotinCountMin: string; combine: Combine }): Conditions {
  return { externalMonthsMin: Number(q.externalMonthsMin), slotinCountMin: Number(q.slotinCountMin), combine: q.combine };
}

export const SLOTIN_COUNT_MAX = 100;
export const EXTERNAL_MONTHS_MAX = 600;
