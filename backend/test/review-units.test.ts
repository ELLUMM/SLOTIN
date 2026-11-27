import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatBusinessNumber, hasValidCheckDigit, normalizeBusinessNumber } from "../src/modules/workplaces/business-number.ts";
import { sniffType } from "../src/storage/evidence.ts";

describe("business registration number", () => {
  it("accepts a valid check digit with or without hyphens (hand-computed vectors)", () => {
    // 1*1+2*3+3*7+4*1+5*3+6*7+7*1+8*3+9*5 = 165, + floor(9*5/10) = 169 -> check digit (10 - 9) % 10 = 1
    assert.equal(normalizeBusinessNumber("123-45-67891"), "1234567891");
    assert.equal(normalizeBusinessNumber("1234567891"), "1234567891");
    assert.equal(normalizeBusinessNumber(" 111-11-11119 "), "1111111119");
    assert.equal(hasValidCheckDigit("9999999997"), true);
  });

  it("rejects a wrong check digit, wrong lengths, letters and odd separators", () => {
    for (const bad of ["123-45-67890", "1234567892", "123456789", "12345678911", "123-45-6789a", "123 45 67891", "123--45-67891", "12-345-67891", ""]) {
      assert.equal(normalizeBusinessNumber(bad), null, bad);
    }
  });

  it("formats for display", () => assert.equal(formatBusinessNumber("1234567891"), "123-45-67891"));
});

describe("evidence type detection (magic bytes only)", () => {
  it("detects PDF, PNG and JPEG and nothing else", () => {
    assert.deepEqual(sniffType(Buffer.from("%PDF-1.7")), { mimeType: "application/pdf", ext: "pdf" });
    assert.deepEqual(sniffType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), { mimeType: "image/png", ext: "png" });
    assert.deepEqual(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xdb])), { mimeType: "image/jpeg", ext: "jpg" });
    for (const bad of [Buffer.from("%PDF"), Buffer.from("GIF89a"), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("<html>"), Buffer.alloc(0)]) {
      assert.equal(sniffType(bad), null);
    }
  });
});
