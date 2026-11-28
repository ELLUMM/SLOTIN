/**
 * Career extraction: PDF text layer reading (PDF.js) on synthetic PDFs made with PDFKit (fictional data).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tablePdf } from "./extract-helpers.ts";
import { readPdfText, toLines } from "../src/modules/credentials/extract/pdf-text.ts";
import { AppError } from "../src/http/errors.ts";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof AppError ? e.code : `raw:${(e as Error).message}`;
  }
};

describe("career extraction: PDF text layer", () => {
  it("reads Korean text runs with positions, grouped into lines per page", async () => {
    const pdf = await tablePdf([
      [
        ["사업장명", "근로연월", "근로일수"],
        ["가상카페 강남점", "2025-03", "5"],
        ["가상 분식", "2025-04", "3"],
      ],
      [["가상카페 강남점", "2025-05", "2"]],
    ]);
    const pages = await readPdfText(pdf);
    assert.equal(pages.length, 2);
    const lines = toLines(pages);
    assert.deepEqual(
      lines.map((l) => [l.page, l.text]),
      [
        [1, "사업장명 근로연월 근로일수"],
        [1, "가상카페 강남점 2025-03 5"],
        [1, "가상 분식 2025-04 3"],
        [2, "가상카페 강남점 2025-05 2"],
      ],
    );
    // columns keep their x order and positions
    assert.ok(lines[1].items[0].x < lines[1].items[1].x);
    assert.ok(Math.abs(lines[1].items[1].x - 170) < 2);
  });

  it("errors carry codes only: no text layer, not a PDF, too many pages, too large", async () => {
    assert.equal(await code(readPdfText(await tablePdf([[]], { noText: true }))), "NO_TEXT_LAYER");
    assert.equal(await code(readPdfText(new TextEncoder().encode("%PDF-1.7 broken"))), "PDF_UNREADABLE");
    const three = await tablePdf([[["a"]], [["b"]], [["c"]]]);
    assert.equal(await code(readPdfText(three, { maxBytes: 10_000_000, maxPages: 2, timeoutMs: 10_000 })), "PDF_TOO_MANY_PAGES");
    assert.equal(await code(readPdfText(three, { maxBytes: 100, maxPages: 50, timeoutMs: 10_000 })), "PDF_TOO_LARGE");
  });
});
