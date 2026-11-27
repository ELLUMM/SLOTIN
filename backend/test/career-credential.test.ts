import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { keccak256 } from "ethers";
import {
  aggregateMonths,
  buildCredential,
  canonicalCredentialJson,
  computeCredentialHash,
  type CredentialInput,
  CredentialValidationError,
  currentKstMonth,
  decodeMonths,
  encodeMonths,
  parseCredentialJson,
  summaryMonths,
} from "../../shared/career/credential.ts";

interface Vector {
  name: string;
  input: CredentialInput;
  canonical: string;
  credentialHash: string;
  months: number[];
  packedMonths: string;
  sameHashAs?: string;
  differentHashFrom?: string;
}
const { vectors } = JSON.parse(readFileSync(new URL("../../shared/career/test-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] };
const byName = new Map(vectors.map((v) => [v.name, v]));
const base = () => structuredClone(byName.get("base")!.input) as CredentialInput & Record<string, unknown>;
const NOW = "2026-11";

describe("shared/career credential: test vectors (expected values computed independently with Python + OpenSSL)", () => {
  for (const v of vectors) {
    it(`${v.name}: canonical JSON, credentialHash, months and packed months match`, () => {
      const doc = buildCredential(v.input, NOW);
      assert.equal(canonicalCredentialJson(doc), v.canonical);
      assert.equal(computeCredentialHash(doc, keccak256), v.credentialHash);
      assert.deepEqual(summaryMonths(doc), v.months);
      assert.equal(encodeMonths(summaryMonths(doc)).toString(), v.packedMonths);
      assert.deepEqual(decodeMonths(BigInt(v.packedMonths)), v.months);
      // the canonical text parses back to the same document
      assert.deepEqual(parseCredentialJson(v.canonical, NOW), doc);
    });
  }

  it("relations between vectors", () => {
    for (const v of vectors) {
      if (v.sameHashAs) assert.equal(v.credentialHash, byName.get(v.sameHashAs)!.credentialHash, v.name);
      if (v.differentHashFrom) assert.notEqual(v.credentialHash, byName.get(v.differentHashFrom)!.credentialHash, v.name);
    }
  });
});

describe("shared/career credential: aggregation rules", () => {
  const c = (key: string, cat: string, months: string, bn?: string) => ({ workplaceName: key, workCategoryCode: cat, verifiedMonths: months, ...(bn ? { businessNumber: bn } : {}) });

  it("same workplace + same month counts once; other workplaces count separately; no-record months are not counted", () => {
    assert.deepEqual(aggregateMonths([c("A", "1", "2025-01,2025-02", "1111111119"), c("A2", "1", "2025-02,2025-05", "1111111119")]), [3, 0, 0, 0, 0]);
    assert.deepEqual(aggregateMonths([c("A", "1", "2025-01,2025-02", "1111111119"), c("B", "1", "2025-01,2025-02", "9999999997")]), [4, 0, 0, 0, 0]);
    // without a business number the normalized name is the key
    assert.deepEqual(aggregateMonths([c("가상 카페", "2", "2025-01"), c("가상 카페", "2", "2025-01"), c("가상 카페 2호", "2", "2025-01")]), [0, 2, 0, 0, 0]);
    // a business number and a name never collide
    assert.deepEqual(aggregateMonths([c("1111111119", "5", "2025-01"), c("x", "5", "2025-01", "1111111119")]), [0, 0, 0, 0, 2]);
  });

  it("currentKstMonth switches at 15:00 UTC on the last day of the month", () => {
    assert.equal(currentKstMonth(Date.UTC(2026, 10, 30, 14, 59, 59)), "2026-11");
    assert.equal(currentKstMonth(Date.UTC(2026, 10, 30, 15, 0, 0)), "2026-12");
  });

  it("months encoding: 16 bits per category, limits enforced", () => {
    assert.equal(encodeMonths([1, 0, 0, 0, 0]), 1n);
    assert.equal(encodeMonths([0, 0, 0, 0, 1]), 1n << 64n);
    assert.equal(encodeMonths([65535, 65535, 65535, 65535, 65535]), (1n << 80n) - 1n);
    assert.throws(() => encodeMonths([65536, 0, 0, 0, 0]), CredentialValidationError);
    assert.throws(() => encodeMonths([1, 2, 3, 4]), CredentialValidationError);
    assert.throws(() => decodeMonths(1n << 80n), CredentialValidationError);
  });
});

describe("shared/career credential: invalid input is refused", () => {
  const cases: [string, (i: CredentialInput & Record<string, unknown>) => void, RegExp][] = [
    ["no careers", (i) => (i.careers = []), /careers/],
    ["unknown top-level field", (i) => (i.extra = "x"), /extra: unknown field/],
    ["unknown career field", (i) => ((i.careers[0] as unknown as Record<string, unknown>).dress = "x"), /dress: unknown field/],
    ["empty month list", (i) => ((i.careers[0] as unknown as { verifiedMonths: string[] }).verifiedMonths = []), /at least one month/],
    ["bad month format", (i) => ((i.careers[0] as unknown as { verifiedMonths: string[] }).verifiedMonths = ["2025-13"]), /invalid month/],
    ["month before 2000-01", (i) => ((i.careers[0] as unknown as { verifiedMonths: string[] }).verifiedMonths = ["1999-12"]), /before 2000-01/],
    ["future month (KST)", (i) => ((i.careers[0] as unknown as { verifiedMonths: string[] }).verifiedMonths = ["2026-12"]), /future/],
    ["category 0", (i) => ((i.careers[0] as unknown as { workCategoryCode: number }).workCategoryCode = 0), /work category/],
    ["category 6", (i) => ((i.careers[0] as unknown as { workCategoryCode: string }).workCategoryCode = "6"), /work category/],
    ["bad business number checksum", (i) => ((i.careers[0] as unknown as { businessNumber: string }).businessNumber = "111-11-11110"), /business registration/],
    ["empty workplace name", (i) => ((i.careers[0] as unknown as { workplaceName: string }).workplaceName = "  "), /workplaceName/],
    ["too long subject name", (i) => (i.subjectName = "가".repeat(101)), /subjectName/],
    ["empty optional job title (omit instead)", (i) => ((i.careers[0] as unknown as { jobTitle: string }).jobTitle = ""), /jobTitle/],
    ["zero owner", (i) => (i.owner = "0x" + "0".repeat(40)), /owner/],
    ["short salt", (i) => (i.salt = "0x1234"), /salt/],
    ["version 0", (i) => (i.version = 0), /version/],
    ["bad cid", (i) => (i.evidence = { cid: "../etc", sha256: i.evidence.sha256 }), /cid/],
    ["bad sha256", (i) => (i.evidence = { cid: i.evidence.cid, sha256: "abc" }), /sha256/],
    ["reviewedAt not ISO UTC", (i) => (i.reviewedAt = "2026-11-27"), /reviewedAt/],
  ];
  for (const [name, mutate, re] of cases) {
    it(name, () => {
      const input = base();
      mutate(input);
      assert.throws(() => buildCredential(input, NOW), (e: Error) => e instanceof CredentialValidationError && re.test(e.message));
    });
  }

  it("a file that is not exactly canonical, or whose summary was edited, is refused", () => {
    const v = byName.get("base")!;
    const doc = JSON.parse(v.canonical) as Record<string, unknown>;
    // pretty-printed
    assert.throws(() => parseCredentialJson(JSON.stringify(doc, null, 1)), /canonical/);
    // summary inflated
    const inflated = structuredClone(doc) as { summary: Record<string, string> };
    inflated.summary["3"] = "30";
    assert.throws(() => parseCredentialJson(canonicalCredentialJson(inflated as never)), /canonical|summary/);
    // unsorted months in the file
    const unsorted = structuredClone(doc) as { careers: Record<string, { verifiedMonths: string }> };
    unsorted.careers["1"].verifiedMonths = "2025-09,2025-08,2025-12";
    assert.throws(() => parseCredentialJson(canonicalCredentialJson(unsorted as never)), /canonical/);
    // career keys not 1..n
    const gap = structuredClone(doc) as { careers: Record<string, unknown> };
    gap.careers["3"] = gap.careers["2"];
    delete gap.careers["2"];
    assert.throws(() => parseCredentialJson(canonicalCredentialJson(gap as never)), /1\.\.n/);
    // other schema
    assert.throws(() => parseCredentialJson(canonicalCredentialJson({ ...doc, schemaVersion: "2" } as never)), /schemaVersion/);
    assert.throws(() => parseCredentialJson("not json"), /valid JSON/);
  });
});
