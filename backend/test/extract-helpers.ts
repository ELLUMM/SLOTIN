/** Synthetic statement PDFs (fictional data, PDFKit) and a test form parser for the career extraction tests. */
import PDFDocument from "pdfkit";
import { FONT_FILE } from "../src/modules/history/certificate.ts";
import type { TextLine } from "../src/modules/credentials/extract/pdf-text.ts";
import type { ParsedStatement, StatementParser, StatementRecord } from "../src/modules/credentials/extract/statement.ts";

/** a PDF with rows of cells per page (fixed x per column), Korean font */
export async function tablePdf(pages: string[][][], opts: { noText?: boolean } = {}): Promise<Uint8Array> {
  const doc = new PDFDocument({ size: "A4", margin: 40 });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => doc.on("end", () => r()));
  doc.font(FONT_FILE).fontSize(9);
  pages.forEach((rows, pi) => {
    if (pi > 0) doc.addPage();
    if (opts.noText) {
      doc.rect(50, 50, 200, 100).fill("#888");
      return;
    }
    rows.forEach((cells, ri) => cells.forEach((c, ci) => c !== "" && doc.text(c, 40 + ci * 130, 60 + ri * 20, { lineBreak: false })));
  });
  doc.end();
  await done;
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * A made-up form for tests only (NOT one of the real statements): title "테스트 근로내역서", a line
 * "성명 <name>", then a header row 사업장관리번호 | 사업장명 | 사업자등록번호 | 근로연월 and data rows.
 * Cells are matched to the header columns by x position; an empty cell is null.
 */
export const TEST_FORM_HEADER = ["사업장관리번호", "사업장명", "사업자등록번호", "근로연월"];
export const testParser: StatementParser = {
  id: "test-form",
  detect: (lines) => lines.some((l) => l.text === "테스트 근로내역서"),
  parse(lines: readonly TextLine[]): ParsedStatement {
    const name = lines.find((l) => l.text.startsWith("성명 "))?.text.slice(3).trim() ?? null;
    const records: StatementRecord[] = [];
    let columns: number[] | null = null;
    for (const l of lines) {
      if (TEST_FORM_HEADER.every((h) => l.items.some((i) => i.text === h))) {
        columns = TEST_FORM_HEADER.map((h) => l.items.find((i) => i.text === h)!.x);
        continue;
      }
      if (columns === null || l.text === "테스트 근로내역서" || l.text.startsWith("성명 ")) continue;
      const cell = (c: number) => l.items.filter((i) => Math.abs(i.x - columns![c]) < 20).map((i) => i.text).join(" ").trim() || null;
      records.push({ managementNumber: cell(0), workplaceName: cell(1), businessNumber: cell(2), month: cell(3) });
    }
    return { form: "test-form", subjectName: name, records };
  },
};

/** a statement PDF of the test form */
export const testStatement = (name: string, rows: string[][]) => tablePdf([[["테스트 근로내역서"], [`성명 ${name}`], TEST_FORM_HEADER, ...rows]]);

/** one row of the synthetic 일용근로·노무제공내역서 (fictional data) */
export interface DailyWorkRow {
  month: string; // as printed, e.g. "2025/08"
  workplace: string;
  job?: string;
  days?: string;
  count?: number;
  pay?: string;
}

/**
 * A synthetic 일용근로·노무제공내역서 (근로자용/피보험자용) with the table layout of the issued form
 * (column widths, two-line header cells, character-wrapped long cells, rows continued on the next page
 * without a header, notes after the table). All values are fictional; the birth date and numbers are
 * placeholders that the parser must never return.
 */
export async function dailyWorkStatementPdf(opts: {
  name: string;
  rows: DailyWorkRow[];
  rowsOnFirstPage?: number;
  /** printed selected-row count (defaults to rows.length) */
  stated?: number;
}): Promise<Uint8Array> {
  const doc = new PDFDocument({ size: "A4", margin: 0 });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => doc.on("end", () => r()));
  doc.font(FONT_FILE).lineWidth(0.6);
  const X = [41, 69, 120, 205, 262, 319, 362, 433, 504, 551];
  const width = (k: number) => X[k + 1] - X[k];
  const centred = (s: string, k: number, y: number, size = 9) => {
    doc.fontSize(size);
    doc.text(s, X[k] + (width(k) - doc.widthOfString(s)) / 2, y, { lineBreak: false });
  };
  const left = (s: string, k: number, y: number, size = 9) => doc.fontSize(size).text(s, X[k] + 4, y, { lineBreak: false });
  const right = (s: string, k: number, y: number, size = 9) => {
    doc.fontSize(size);
    doc.text(s, X[k + 1] - 4 - doc.widthOfString(s), y, { lineBreak: false });
  };
  /** wraps by character to the column width like the issued form */
  const wrap = (s: string, k: number, size = 9) => {
    doc.fontSize(size);
    const out: string[] = [];
    let cur = "";
    for (const ch of s) {
      if (doc.widthOfString(cur + ch) > width(k) - 8 && cur !== "") {
        out.push(cur);
        cur = ch;
      } else cur += ch;
    }
    return [...out, cur];
  };
  const cell = (k: number, top: number, h: number, lines: string[], align: "left" | "centre" = "left", size = 9) => {
    const lh = size + 1;
    const y0 = top + (h - lines.length * lh) / 2;
    lines.forEach((l, n) => (align === "left" ? left(l, k, y0 + n * lh, size) : centred(l, k, y0 + n * lh, size)));
  };

  // title and applicant block
  doc.rect(X[0], 36, X[9] - X[0], 152).stroke();
  centred("□산재보험 ☑고용보험", 3, 46, 15);
  doc.fontSize(15).text("일용근로·노무제공내역서 (근로자용/피보험자용)", 0, 66, { width: 595, align: "center" });
  doc.fontSize(9);
  doc.text("발급번호", 52, 104, { lineBreak: false }).text("0000-0000-0000", 110, 104, { lineBreak: false });
  doc.text("발급일자", 232, 104, { lineBreak: false }).text("2026년 11월 27일", 290, 104, { lineBreak: false });
  doc.text("신청인", 58, 132, { lineBreak: false }).text("성 명", 122, 132, { lineBreak: false });
  doc.text(opts.name, 222, 132, { lineBreak: false }).text("생년월일", 330, 132, { lineBreak: false }).text("1900.01.01", 420, 132, { lineBreak: false });
  doc.text("조회기간", 52, 166, { lineBreak: false }).text("전체", 320, 156, { lineBreak: false });
  const stated = opts.stated ?? opts.rows.length;
  doc.text(`(조회기간 총 ${stated}개 이력 중 ${stated}개 이력 선택 발급 요청)`, 212, 172, { lineBreak: false });

  // header
  const HT = 188;
  const HH = 42;
  const header = [["일련", "번호"], ["근로", "년월"], ["사업장명"], ["직종명", "(코드)"], ["근로", "일자"], ["근로", "일수"], ["임금총액"], ["보수총액"], ["근로자", "구분"]];
  header.forEach((h, k) => {
    doc.rect(X[k], HT, width(k), HH).stroke();
    cell(k, HT, HH, h, "centre");
  });

  const RH = 28.5;
  const perFirst = opts.rowsOnFirstPage ?? 17;
  let top = HT + HH;
  opts.rows.forEach((r, i) => {
    if (i === perFirst) {
      doc.addPage();
      top = 34;
    }
    for (let k = 0; k < 9; k++) doc.rect(X[k], top, width(k), RH).stroke();
    cell(0, top, RH, [String(i + 1)], "centre");
    cell(1, top, RH, [r.month], "centre");
    cell(2, top, RH, wrap(r.workplace, 2));
    cell(3, top, RH, wrap(r.job ?? "판매 종사자(615)", 3));
    cell(4, top, RH, wrap(r.days ?? "1,2,3", 4), "centre");
    right(`${r.count ?? 3} 일`, 5, top + 9);
    right(`${r.pay ?? "100,000"} 원`, 6, top + 9);
    right(`${r.pay ?? "100,000"} 원`, 7, top + 9);
    cell(8, top, RH, ["근로자"], "centre");
    top += RH;
  });

  // notes and issuer (after the table)
  doc.fontSize(9);
  doc.text("※ 본 자료는 산재보험·고용보험 자격의 확인을 위하여 근로자/피보험자 본인에게 제공하는 것으로,", 46, top + 20, { lineBreak: false });
  doc.text("경력증명 등 다른 목적으로 활용 시 발생하는 문제에 대해서는 책임을 지지 않습니다.", 54, top + 32, { lineBreak: false });
  doc.text("위와 같이 자격내역을 알려드립니다.", 220, top + 90, { lineBreak: false });
  doc.text("2026년 11월 27일", 250, top + 116, { lineBreak: false });
  doc.end();
  await done;
  return new Uint8Array(Buffer.concat(chunks));
}
