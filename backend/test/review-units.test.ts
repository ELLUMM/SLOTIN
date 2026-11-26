import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { careerMonths } from "../src/modules/careers/months.ts";
import { dayNumber, todayKst } from "../src/modules/careers/dates.ts";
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

describe("KST calendar dates", () => {
  it("today in Korea is UTC + 9 h", () => {
    assert.equal(todayKst(Date.UTC(2026, 10, 26, 14, 59, 59)), "2026-11-26");
    assert.equal(todayKst(Date.UTC(2026, 10, 26, 15, 0, 0)), "2026-11-27");
  });

  it("accepts real dates only", () => {
    assert.equal(dayNumber("1970-01-02"), 1);
    assert.equal(dayNumber("2024-02-29") !== null, true);
    for (const bad of ["2025-02-29", "2025-13-01", "2025-04-31", "2025-1-01", "20250101", "1899-12-31", "2025-01-01T00:00:00Z"]) {
      assert.equal(dayNumber(bad), null, bad);
    }
  });
});

describe("careerMonths (approved external careers)", () => {
  const c = (businessNumber: string, workCategoryCode: number, startDate: string, endDate: string) => ({ businessNumber, workCategoryCode, startDate, endDate });

  it("counts both ends and floors days / 30", () => {
    assert.deepEqual(careerMonths([c("A", 1, "2025-01-01", "2025-01-30")]), [{ workCategoryCode: 1, days: 30, months: 1, workplaces: 1 }]);
    assert.deepEqual(careerMonths([c("A", 1, "2025-01-01", "2025-01-29")]), [{ workCategoryCode: 1, days: 29, months: 0, workplaces: 1 }]);
    assert.deepEqual(careerMonths([c("A", 1, "2025-03-05", "2025-03-05")]), [{ workCategoryCode: 1, days: 1, months: 0, workplaces: 1 }]);
  });

  it("removes overlaps and duplicate submissions within the same business number only", () => {
    const sameWorkplace = careerMonths([
      c("A", 1, "2025-01-01", "2025-02-14"), // 45 days
      c("A", 1, "2025-02-01", "2025-03-02"), // overlaps 14 days; union 2025-01-01..03-02 = 61 days
      c("A", 1, "2025-01-01", "2025-02-14"), // duplicate submission
    ]);
    assert.deepEqual(sameWorkplace, [{ workCategoryCode: 1, days: 61, months: 2, workplaces: 1 }]);
  });

  it("sums different business numbers even when the periods overlap", () => {
    const r = careerMonths([c("A", 1, "2025-01-01", "2025-01-30"), c("B", 1, "2025-01-01", "2025-01-30")]);
    assert.deepEqual(r, [{ workCategoryCode: 1, days: 60, months: 2, workplaces: 2 }]);
  });

  it("keeps work categories apart; adjacent periods are not double counted", () => {
    const r = careerMonths([
      c("A", 3, "2025-01-01", "2025-01-15"),
      c("A", 3, "2025-01-16", "2025-01-31"), // adjacent: 31 days in total
      c("A", 1, "2025-01-01", "2025-01-31"), // other category, counted separately
    ]);
    assert.deepEqual(r, [
      { workCategoryCode: 1, days: 31, months: 1, workplaces: 1 },
      { workCategoryCode: 3, days: 31, months: 1, workplaces: 1 },
    ]);
  });

  it("returns nothing for no careers and refuses invalid periods", () => {
    assert.deepEqual(careerMonths([]), []);
    assert.throws(() => careerMonths([c("A", 1, "2025-02-01", "2025-01-01")]));
  });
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
