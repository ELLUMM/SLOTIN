/**
 * Hiring-condition judgment (shared/matching/qualify.ts, IMPLEMENTATION_PLAN C1): ACTIVE SBT base eligibility,
 * AND / OR over the used conditions (0 = not used), boundaries, and failed reads that are never 0 or "not met".
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keccak256, Wallet } from "ethers";
import { type Conditions, conditionsOf, qualify, type SbtRead, type SlotinRead } from "../../shared/matching/qualify.ts";
import { buildTermsDocument, canonicalTermsJson, parseCanonicalTerms } from "../../shared/terms/terms.ts";
import vectors from "../../shared/terms/test-vectors.json" with { type: "json" };

const active = (months: number): SbtRead => ({ state: "OK", credential: "ACTIVE", tokenId: "1", version: 1, months });
const revoked: SbtRead = { state: "OK", credential: "REVOKED", tokenId: "1", version: 2, months: 99 };
const none: SbtRead = { state: "OK", credential: "NONE", tokenId: null, version: null, months: 0 };
const down = { state: "UNAVAILABLE" } as const;
const trades = (count: number): SlotinRead => ({ state: "OK", count, unverifiedExcluded: 0 });
const c = (externalMonthsMin: number, slotinCountMin: number, combine: "AND" | "OR" = "AND"): Conditions => ({ externalMonthsMin, slotinCountMin, combine });
const v = (cond: Conditions, sbt: SbtRead | null, slotin: SlotinRead | null) => {
  const r = qualify(cond, sbt, slotin);
  return [r.verdict, r.reason];
};

describe("hiring-condition judgment", () => {
  it("base eligibility: ACTIVE SBT always required and verified first", () => {
    assert.deepEqual(v(c(0, 0), active(0), null), ["QUALIFIED", null]); // both 0: the SBT alone
    assert.deepEqual(v(c(0, 0), none, null), ["NOT_QUALIFIED", "NO_CREDENTIAL"]);
    assert.deepEqual(v(c(0, 0), null, null), ["NOT_QUALIFIED", "NO_WALLET"]);
    // revoked: refused even when the SlotIn condition is clearly met (OR)
    assert.deepEqual(v(c(12, 1, "OR"), revoked, trades(10)), ["NOT_QUALIFIED", "CREDENTIAL_REVOKED"]);
    // unreadable SBT: unverifiable even when SlotIn is met (the base must be verified)
    assert.deepEqual(v(c(12, 1, "OR"), down, trades(10)), ["UNVERIFIABLE", "CHAIN_UNAVAILABLE"]);
  });

  it("AND: every used condition, boundaries inclusive, 0 = not used", () => {
    assert.deepEqual(v(c(3, 2), active(3), trades(2)), ["QUALIFIED", null]);
    assert.deepEqual(v(c(3, 2), active(2), trades(2)), ["NOT_QUALIFIED", "NOT_ENOUGH_MONTHS"]);
    assert.deepEqual(v(c(3, 2), active(3), trades(1)), ["NOT_QUALIFIED", "NOT_ENOUGH_SLOTIN"]);
    assert.deepEqual(v(c(0, 2), active(0), trades(2)), ["QUALIFIED", null]);
    assert.deepEqual(v(c(3, 0), active(3), null), ["QUALIFIED", null]);
    // a certain miss decides even when the other read failed; otherwise a failed read is unverifiable
    assert.deepEqual(v(c(3, 2), active(1), down), ["NOT_QUALIFIED", "NOT_ENOUGH_MONTHS"]);
    assert.deepEqual(v(c(3, 2), active(3), down), ["UNVERIFIABLE", "CHAIN_UNAVAILABLE"]);
  });

  it("OR: one used condition is enough; a 0 side is excluded; a verified hit decides over a failed read", () => {
    assert.deepEqual(v(c(12, 2, "OR"), active(1), trades(2)), ["QUALIFIED", null]);
    assert.deepEqual(v(c(12, 2, "OR"), active(12), trades(0)), ["QUALIFIED", null]);
    assert.deepEqual(v(c(12, 2, "OR"), active(11), trades(1)), ["NOT_QUALIFIED", "CONDITIONS_NOT_MET"]);
    // 0 on one side: only the other condition (not a free pass)
    assert.deepEqual(v(c(0, 2, "OR"), active(50), trades(1)), ["NOT_QUALIFIED", "NOT_ENOUGH_SLOTIN"]);
    assert.deepEqual(v(c(6, 0, "OR"), active(5), null), ["NOT_QUALIFIED", "NOT_ENOUGH_MONTHS"]);
    assert.deepEqual(v(c(0, 0, "OR"), active(0), null), ["QUALIFIED", null]);
    assert.deepEqual(v(c(12, 2, "OR"), active(12), down), ["QUALIFIED", null]); // external verified
    assert.deepEqual(v(c(12, 2, "OR"), active(1), down), ["UNVERIFIABLE", "CHAIN_UNAVAILABLE"]); // not certain
  });

  it("evidence is aggregate only: counts, requirements and statuses (no job ids or hashes)", () => {
    const r = qualify(c(3, 2, "OR"), active(4), { state: "OK", count: 1, unverifiedExcluded: 2 });
    assert.deepEqual(r.external, { status: "MET", required: 3, value: 4 });
    assert.deepEqual(r.slotin, { status: "NOT_MET", required: 2, value: 1, unverifiedExcluded: 2 });
    assert.deepEqual(Object.keys(r).sort(), ["base", "combine", "external", "reason", "slotin", "verdict"]);
    const failed = qualify(c(3, 2), active(4), down);
    assert.deepEqual(failed.slotin, { status: "UNKNOWN", required: 2, value: null, unverifiedExcluded: null }); // never 0
  });

  it("terms schema v1 unchanged: SlotIn count and OR are hashed in the existing fields; old documents keep their hashes", () => {
    const doc = buildTermsDocument({
      chainId: 31337, escrow: Wallet.createRandom().address, employer: Wallet.createRandom().address, wage: "1", workStart: "100", workEnd: "200",
      workCategoryCode: 3, workplaceName: "가상", workLocation: "서울", title: "t", qualification: { externalMonthsMin: 6, slotinCountMin: 5, combine: "OR" }, salt: "0x" + "11".repeat(32),
    });
    const json = canonicalTermsJson(doc);
    assert.equal(doc.schemaVersion, "1");
    assert.ok(json.includes('"qualification":{"combine":"OR","externalMonthsMin":"6","slotinCountMin":"5"}'));
    assert.deepEqual(conditionsOf(parseCanonicalTerms(json).qualification), { externalMonthsMin: 6, slotinCountMin: 5, combine: "OR" });
    // changing a condition changes the hash (the DB copy cannot be swapped silently)
    const other = canonicalTermsJson({ ...doc, qualification: { ...doc.qualification, slotinCountMin: "4" } });
    assert.notEqual(keccak256(new TextEncoder().encode(json)), keccak256(new TextEncoder().encode(other)));
    // the shared v1 vectors still parse into conditions (a recent-work field, if present, is ignored as a condition)
    const list = (vectors as unknown as { vectors: { name: string; canonical: string; termsHash: string }[] }).vectors;
    assert.equal(list.length, 10);
    for (const v of list) {
      assert.equal(keccak256(new TextEncoder().encode(v.canonical)), v.termsHash, v.name); // hashes unchanged
      const q = conditionsOf(parseCanonicalTerms(v.canonical).qualification);
      assert.ok(q.combine === "AND" || q.combine === "OR", v.name);
    }
  });
});
