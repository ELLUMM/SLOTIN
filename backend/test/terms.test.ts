import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { keccak256 } from "ethers";
import { CanonicalizationError, canonicalize } from "../../shared/terms/canonical.ts";
import {
  buildTermsDocument,
  canonicalTermsJson,
  computeTermsHash,
  generateSalt,
  parseCanonicalTerms,
  type TermsInput,
  TermsValidationError,
} from "../../shared/terms/terms.ts";

interface Vector {
  name: string;
  input: TermsInput;
  canonical: string;
  termsHash: string;
  sameHashAs?: string;
  differentHashFrom?: string;
}
const { vectors } = JSON.parse(
  readFileSync(new URL("../../shared/terms/test-vectors.json", import.meta.url), "utf8"),
) as { vectors: Vector[] };
const byName = new Map(vectors.map((v) => [v.name, v]));
const hashOf = (input: TermsInput) => computeTermsHash(buildTermsDocument(input), keccak256);
const base = () => structuredClone(byName.get("base")!.input) as TermsInput & Record<string, unknown>;

describe("shared/terms: test vectors (expected values computed independently with Python + OpenSSL)", () => {
  for (const v of vectors) {
    it(`${v.name}: canonical JSON and termsHash match the fixed reference`, () => {
      const doc = buildTermsDocument(v.input);
      assert.equal(canonicalTermsJson(doc), v.canonical);
      assert.equal(computeTermsHash(doc, keccak256), v.termsHash);
    });
  }

  it("relations: same data -> same hash, changed data / salt / optional field -> different hash", () => {
    for (const v of vectors) {
      if (v.sameHashAs) assert.equal(v.termsHash, byName.get(v.sameHashAs)!.termsHash, v.name);
      if (v.differentHashFrom) assert.notEqual(v.termsHash, byName.get(v.differentHashFrom)!.termsHash, v.name);
    }
    // the five named cases the policy asks for
    assert.equal(byName.get("key-order")!.termsHash, byName.get("base")!.termsHash);
    assert.equal(byName.get("hangul-nfd")!.termsHash, byName.get("base")!.termsHash);
    assert.notEqual(byName.get("break-zero")!.termsHash, byName.get("optional-omitted")!.termsHash);
    assert.notEqual(byName.get("wage-changed")!.termsHash, byName.get("base")!.termsHash);
    assert.notEqual(byName.get("salt-changed")!.termsHash, byName.get("base")!.termsHash);
  });

  it("optional fields that are not entered are absent; breakMinutes 0 is present", () => {
    const omitted = buildTermsDocument(byName.get("optional-omitted")!.input);
    assert.equal("breakMinutes" in omitted, false);
    assert.equal("duties" in omitted, false);
    assert.equal("recentWorkWithinDays" in omitted.qualification, false);
    assert.equal(buildTermsDocument(byName.get("break-zero")!.input).breakMinutes, "0");
    const asNumber = { ...byName.get("optional-omitted")!.input, breakMinutes: 0 };
    assert.equal(hashOf(asNumber), byName.get("break-zero")!.termsHash);
  });

  it("a stored canonical text round-trips; a non-canonical text is refused", () => {
    const v = byName.get("escapes")!;
    const doc = parseCanonicalTerms(v.canonical);
    assert.equal(computeTermsHash(doc, keccak256), v.termsHash);
    assert.throws(() => parseCanonicalTerms(JSON.stringify(JSON.parse(v.canonical), null, 2)), TermsValidationError);
  });

  it("generateSalt returns 32 random bytes as lowercase hex", () => {
    const a = generateSalt();
    const b = generateSalt();
    assert.match(a, /^0x[0-9a-f]{64}$/);
    assert.notEqual(a, b);
  });
});

describe("shared/terms: invalid input is rejected", () => {
  const cases: [string, (i: Record<string, unknown>) => void, string][] = [
    ["lone high surrogate in text", (i) => (i.title = "bad \ud800 text"), "title"],
    ["lone low surrogate in text", (i) => (i.duties = "\udc00"), "duties"],
    ["null required text", (i) => (i.workplaceName = null), "workplaceName"],
    ["null optional field (omit instead)", (i) => (i.breakMinutes = null), "breakMinutes"],
    ["empty optional text (omit instead)", (i) => (i.duties = "   "), "duties"],
    ["empty required text", (i) => (i.title = ""), "title"],
    ["number with leading zero", (i) => (i.breakMinutes = "030"), "breakMinutes"],
    ["negative integer string", (i) => (i.breakMinutes = "-1"), "breakMinutes"],
    ["negative number", (i) => (i.breakMinutes = -1), "breakMinutes"],
    ["fraction", (i) => (i.breakMinutes = 1.5), "breakMinutes"],
    ["exponent string", (i) => (i.wage = "1e18"), "wage"],
    ["padded integer string", (i) => (i.workStart = " 1796000000"), "workStart"],
    ["unsafe JS number", (i) => (i.wage = 2 ** 60), "wage"],
    ["NaN", (i) => (i.chainId = Number.NaN), "chainId"],
    ["boolean as integer", (i) => (i.workCategoryCode = true), "workCategoryCode"],
    ["zero wage", (i) => (i.wage = "0"), "wage"],
    ["wage above uint256", (i) => (i.wage = (2n ** 256n).toString()), "wage"],
    ["work end not after start", (i) => (i.workEnd = i.workStart), "workEnd"],
    ["work category 0", (i) => (i.workCategoryCode = "0"), "workCategoryCode"],
    ["work category 6", (i) => (i.workCategoryCode = "6"), "workCategoryCode"],
    ["address without 0x", (i) => (i.escrow = (i.escrow as string).slice(2)), "escrow"],
    ["address too short", (i) => (i.employer = "0x1234"), "employer"],
    ["address with non-hex", (i) => (i.employer = `0x${"g".repeat(40)}`), "employer"],
    ["zero address", (i) => (i.employer = `0x${"0".repeat(40)}`), "employer"],
    ["salt too short", (i) => (i.salt = "0xabcd"), "salt"],
    ["salt with non-hex", (i) => (i.salt = `0x${"z".repeat(64)}`), "salt"],
    ["combine not AND / OR", (i) => ((i.qualification as Record<string, unknown>).combine = "and"), "qualification.combine"],
    ["unknown field (no extra terms)", (i) => (i.dressCode = "black"), "dressCode"],
    ["unknown qualification field", (i) => ((i.qualification as Record<string, unknown>).freeText = "x"), "qualification.freeText"],
    ["unsupported schema version", (i) => (i.schemaVersion = "2"), "schemaVersion"],
  ];
  for (const [label, mutate, field] of cases) {
    it(label, () => {
      const input = base();
      mutate(input);
      assert.throws(
        () => buildTermsDocument(input),
        (e: unknown) => e instanceof TermsValidationError && e.field === field,
      );
    });
  }

  it("canonicalize accepts only strings and plain objects with well-formed Unicode", () => {
    for (const bad of [1, 1n, true, null, undefined, ["a"], { a: 1 }, { a: null }, { a: undefined }, new Date(0)]) {
      assert.throws(() => canonicalize(bad), CanonicalizationError);
    }
    assert.throws(() => canonicalize({ "\ud800": "x" }), CanonicalizationError);
    assert.throws(() => canonicalize("\udfff"), CanonicalizationError);
    assert.equal(canonicalize({ b: "2", a: { d: "4", c: "3" } }), '{"a":{"c":"3","d":"4"},"b":"2"}');
    assert.equal(canonicalize("\u0001\n\"\\ 😀"), '"\\u0001\\n\\"\\\\ 😀"');
  });
});
