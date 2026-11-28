/**
 * Career extraction: the 일용근로·노무제공내역서 (근로자용/피보험자용) parser, on synthetic PDFs with the
 * issued form's table layout (fictional people, workplaces and values; no real document is used).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dailyWorkStatementPdf, type DailyWorkRow, testParser, testStatement } from "./extract-helpers.ts";
import { readPdfText, toLines } from "../src/modules/credentials/extract/pdf-text.ts";
import { dailyWorkStatementParser } from "../src/modules/credentials/extract/daily-work-statement.ts";
import { parseStatement, STATEMENT_PARSERS } from "../src/modules/credentials/extract/statement.ts";
import { extractCareerDraft } from "../src/modules/credentials/extract/index.ts";
import type { Category, ClassifyItem, WorkplaceClassifier } from "../src/modules/credentials/extract/classifier.ts";

const NOW = Date.parse("2026-11-29T00:00:00+09:00");
const warn = (w: { code: string; count: number }[], code: string) => w.find((x) => x.code === code)?.count ?? 0;
const linesOf = async (pdf: Uint8Array) => toLines(await readPdfText(pdf));

function fakeClassifier(byName: Record<string, Category | null>) {
  const calls: ClassifyItem[][] = [];
  const c: WorkplaceClassifier = {
    model: "fake-model",
    async classify(items) {
      calls.push(items.map((i) => ({ ...i })));
      return { status: "OK", categories: new Map(items.map((i) => [i.ref, byName[i.name] ?? null])) };
    },
  };
  return { c, calls };
}

/** months of several workplaces interleaved (newest first, like the issued form), 20 rows over two pages */
const ROWS: DailyWorkRow[] = [
  { month: "2026/05", workplace: "가온편의점 시범점", days: "9,10,16,17,23,24,30", count: 7 },
  { month: "2026/04", workplace: "가온편의점 시범점" },
  { month: "2025/08", workplace: "가온편의점 시범점" },
  { month: "2025/08", workplace: "한빛로지스틱스서비스유한회사", job: "택배원 및 기타 운송 종사자(624)", days: "6,13" }, // same month, other workplace; wraps
  { month: "2025/07", workplace: "가온편의점 시범점" },
  { month: "2025/01", workplace: "바람커피 테스트점" },
  { month: "2025/01", workplace: "가온편의점 시범점" },
  { month: "2024/12", workplace: "도담식당 가상점" },
  { month: "2024/11", workplace: "도담식당 가상점" },
  { month: "2024/11", workplace: "가온편의점 시범점" },
  { month: "2024/10", workplace: "도담식당 가상점" },
  { month: "2024/09", workplace: "도담식당 가상점" },
  { month: "2024/08", workplace: "도담식당 가상점" },
  { month: "2024/07", workplace: "도담식당 가상점" },
  { month: "2024/06", workplace: "도담식당 가상점" },
  { month: "2024/05", workplace: "도담식당 가상점" },
  { month: "2024/04", workplace: "도담식당 가상점" },
  // page 2 (no header)
  { month: "2024/03", workplace: "도담식당 가상점" },
  { month: "2024/01", workplace: "한빛로지스틱스서비스유한회사", job: "택배원 및 기타 운송 종사자(624)", days: "9" },
  { month: "2023/12", workplace: "바람커피 테스트점" },
];

describe("career extraction: 일용근로·노무제공내역서 parser", () => {
  it("is registered, recognises only its form, and the made-up test form is not taken for it", async () => {
    assert.ok(STATEMENT_PARSERS.includes(dailyWorkStatementParser));
    const lines = await linesOf(await dailyWorkStatementPdf({ name: "가상인", rows: ROWS }));
    assert.equal(dailyWorkStatementParser.detect(lines), true);
    assert.equal(testParser.detect(lines), false);
    assert.equal(parseStatement(lines, STATEMENT_PARSERS).form, "daily-work-statement-v1");
    assert.equal(dailyWorkStatementParser.detect(await linesOf(await testStatement("가상인", [["", "가상카페", "", "2025-03"]]))), false);
  });

  it("reads every row on both pages: month as YYYY-MM, wrapped names joined, name of the person; nothing else", async () => {
    const lines = await linesOf(await dailyWorkStatementPdf({ name: "가상인", rows: ROWS }));
    const s = dailyWorkStatementParser.parse(lines);
    assert.equal(s.subjectName, "가상인");
    assert.equal(s.expectedRows, 20);
    assert.equal(s.records.length, 20);
    assert.deepEqual(
      s.records.map((r) => [r.month, r.workplaceName]),
      ROWS.map((r) => [r.month.replace("/", "-"), r.workplace]),
    );
    // the form prints no registration / management number: never filled from other cells
    assert.ok(s.records.every((r) => r.businessNumber === null && r.managementNumber === null));
    // birth date, issue number, days and pay are not part of the result
    const out = JSON.stringify(s);
    for (const absent of ["1900", "0000-0000", "100,000", "9,10,16", "판매", "근로자"]) assert.ok(!out.includes(absent), absent);
  });

  it("groups by workplace name: interleaved months stay with their workplace, equal months at two workplaces kept in both", async () => {
    const { c, calls } = fakeClassifier({ "가온편의점 시범점": 3, 한빛로지스틱스서비스유한회사: 5, "바람커피 테스트점": 1, "도담식당 가상점": 2 });
    const d = await extractCareerDraft(await dailyWorkStatementPdf({ name: "가상인", rows: ROWS }), { classifier: c, parsers: STATEMENT_PARSERS, now: () => NOW });
    assert.equal(d.subjectName, "가상인");
    const by = Object.fromEntries(d.careers.map((x) => [x.workplaceName, x]));
    assert.deepEqual(Object.keys(by).sort(), ["가온편의점 시범점", "도담식당 가상점", "바람커피 테스트점", "한빛로지스틱스서비스유한회사"]);
    assert.deepEqual(by["가온편의점 시범점"].verifiedMonths, ["2024-11", "2025-01", "2025-07", "2025-08", "2026-04", "2026-05"]);
    assert.deepEqual(by["한빛로지스틱스서비스유한회사"].verifiedMonths, ["2024-01", "2025-08"]);
    assert.deepEqual(by["바람커피 테스트점"].verifiedMonths, ["2023-12", "2025-01"]);
    assert.equal(by["도담식당 가상점"].verifiedMonths.length, 10);
    assert.ok(d.careers.every((x) => x.businessNumber === null));
    assert.equal(by["가온편의점 시범점"].workCategoryCode, 3);
    assert.deepEqual(d.warnings, []);
    // only names and refs left the backend: not the person, months, days or pay
    const sent = JSON.stringify(calls);
    assert.deepEqual(calls[0].map((i) => Object.keys(i).sort().join()), ["name,ref", "name,ref", "name,ref", "name,ref"]);
    for (const absent of ["가상인", "2025", "1900", "100,000", "판매"]) assert.ok(!sent.includes(absent), absent);
  });

  it("does not merge different names, keeps person-like names back, and reports unreadable or future months", async () => {
    const rows: DailyWorkRow[] = [
      { month: "2026/12", workplace: "가온편의점 시범점" }, // future (now is 2026-11)
      { month: "2026/10", workplace: "가온편의점 시범점" },
      { month: "2026/10", workplace: "가온편의점 시범점2" }, // a different name: not merged
      { month: "2025/13", workplace: "바람커피 테스트점" }, // not a month: row not used
      { month: "2025/02", workplace: "가상인" }, // contains the person's name: not sent
    ];
    const { c, calls } = fakeClassifier({});
    const d = await extractCareerDraft(await dailyWorkStatementPdf({ name: "가상인", rows }), { classifier: c, parsers: STATEMENT_PARSERS, now: () => NOW });
    assert.deepEqual(
      d.careers.map((x) => [x.workplaceName, x.verifiedMonths.join(), x.categorySource]),
      [
        ["가온편의점 시범점", "2026-10", "UNDETERMINED"],
        ["가온편의점 시범점2", "2026-10", "UNDETERMINED"],
        ["가상인", "2025-02", "NOT_SENT"],
      ],
    );
    assert.equal(warn(d.warnings, "MONTH_EXCLUDED"), 1);
    assert.equal(warn(d.warnings, "UNASSIGNED_ROWS"), 1);
    assert.ok(!JSON.stringify(calls).includes("가상인"));
  });

  it("warns when the stated row count differs from the rows read", async () => {
    const d = await extractCareerDraft(await dailyWorkStatementPdf({ name: "가상인", rows: ROWS.slice(0, 3), stated: 5 }), {
      classifier: null,
      parsers: STATEMENT_PARSERS,
      now: () => NOW,
    });
    assert.equal(warn(d.warnings, "ROW_COUNT_MISMATCH"), 2);
    assert.deepEqual(d.careers.map((x) => x.verifiedMonths.join()), ["2025-08,2026-04,2026-05"]);
  });
});
