/**
 * Parser of 일용근로·노무제공내역서 (근로자용/피보험자용), as issued by 근로복지공단 (2026-11 layout, from
 * a redacted screenshot; verified on synthetic PDFs only, not on an issued PDF).
 *
 * Layout: title, an applicant block (성 명 <name> | 생년월일 ...), the selected row count
 * "(조회기간 총 N개 이력 중 M개 이력 선택 발급 요청)", then one table
 *   일련번호 | 근로년월 | 사업장명 | 직종명(코드) | 근로일자 | 근로일수 | 임금총액 | 보수총액 | 근로자구분
 * continued on later pages without a header, ended by the notes ("※ ...").
 * The form prints neither 사업자등록번호 nor 사업장관리번호: rows are grouped by workplace name only.
 *
 * Header cells and long cells wrap onto two lines inside a row, so rows are not text lines: every row is
 * anchored on its serial number and each item joins the nearest row. Items are assigned to columns by
 * their horizontal centre between the header cells. Only the serial, month and workplace name cells are
 * read; birth date, issue numbers, days and pay are never extracted.
 */
import type { TextItem, TextLine } from "./pdf-text.js";
import type { ParsedStatement, StatementParser, StatementRecord } from "./statement.js";

const compact = (s: string) => s.normalize("NFC").replace(/\s+/g, "");
const TITLE = /일용근로.{0,2}노무제공내역서/;
const KIND = /근로자용|피보험자용/;
const SERIAL = /^[0-9]{1,4}$/;
const MONTH = /^([0-9]{4})[/.-]([0-9]{1,2})$/;
const SELECTED = /총([0-9]{1,4})개이력중([0-9]{1,4})개이력선택/;
const NAME_VALUE = /^[가-힣A-Za-z][가-힣A-Za-z .·-]{0,29}$/;

type Item = TextItem & { page: number; cy: number };
interface Column {
  key: string;
  left: number;
  right: number;
}
interface Bounds {
  lo: number;
  hi: number;
}
interface Layout {
  serial: Bounds;
  month: Bounds;
  name: Bounds;
}

const itemsOf = (lines: readonly TextLine[]): Item[] => lines.flatMap((l) => l.items.map((i) => ({ ...i, page: l.page, cy: i.y + i.height / 2 })));
const cx = (i: TextItem) => i.x + i.width / 2;
const inCol = (i: TextItem, b: Bounds) => cx(i) >= b.lo && cx(i) < b.hi;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** header cells of a page: the items around "사업장명", merged into columns by horizontal overlap */
function headerOf(items: readonly Item[]): { columns: Column[]; bottom: number } | null {
  const anchor = items.find((i) => compact(i.text) === "사업장명");
  if (anchor === undefined) return null;
  const band = Math.max(12, anchor.height * 1.8);
  const cells = items.filter((i) => Math.abs(i.cy - anchor.cy) <= band).sort((a, b) => a.x - b.x);
  const groups: Item[][] = [];
  for (const it of cells) {
    const g = groups.at(-1);
    if (g !== undefined && it.x <= Math.max(...g.map((x) => x.x + x.width)) + 1) g.push(it);
    else groups.push([it]);
  }
  const columns = groups.map((g) => ({
    key: compact([...g].sort((a, b) => a.cy - b.cy || a.x - b.x).map((x) => x.text).join("")),
    left: Math.min(...g.map((x) => x.x)),
    right: Math.max(...g.map((x) => x.x + x.width)),
  }));
  return { columns, bottom: Math.max(...cells.map((i) => i.y + i.height)) };
}

/** column bounds halfway between neighbouring header cells */
function layoutOf(columns: readonly Column[]): Layout | null {
  const bounds = (key: string): Bounds | null => {
    const k = columns.findIndex((c) => c.key === key);
    if (k < 0) return null;
    const lo = k === 0 ? -Infinity : (columns[k - 1].right + columns[k].left) / 2;
    const hi = k === columns.length - 1 ? Infinity : (columns[k].right + columns[k + 1].left) / 2;
    return { lo, hi };
  };
  const serial = bounds("일련번호");
  const month = bounds("근로년월");
  const name = bounds("사업장명");
  const order = ["일련번호", "근로년월", "사업장명"].map((k) => columns.findIndex((c) => c.key === k));
  if (serial === null || month === null || name === null || !(order[0] < order[1] && order[1] < order[2])) return null;
  if (!Number.isFinite(name.hi)) return null; // the next column (직종명) bounds the name
  return { serial, month, name };
}

/** cell text: visual lines top to bottom joined without a space (cells wrap by character), words in a line by their gaps */
function cellText(items: readonly Item[]): string {
  const sorted = [...items].sort((a, b) => a.cy - b.cy || a.x - b.x);
  const lines: Item[][] = [];
  for (const it of sorted) {
    const l = lines.at(-1);
    if (l !== undefined && Math.abs(it.cy - l[0].cy) <= Math.max(2, it.height * 0.4)) l.push(it);
    else lines.push([it]);
  }
  return lines
    .map((l) =>
      l
        .sort((a, b) => a.x - b.x)
        .reduce((s, it, k) => {
          if (k === 0) return it.text;
          const prev = l[k - 1];
          const gap = it.x - (prev.x + prev.width);
          return s + (gap > it.height * 0.2 ? " " : "") + it.text;
        }, ""),
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function subjectNameOf(lines: readonly TextLine[], headerTop: number): string | null {
  for (const l of lines) {
    if (l.page !== 1 || l.y >= headerTop) continue;
    const k = l.items.findIndex((it, idx) => compact(it.text) === "성명" || (compact(it.text) === "성" && compact(l.items[idx + 1]?.text ?? "") === "명"));
    if (k < 0) continue;
    const start = compact(l.items[k].text) === "성명" ? k + 1 : k + 2;
    const value: TextItem[] = [];
    for (const it of l.items.slice(start)) {
      if (/생년월일|주민/.test(compact(it.text))) break;
      value.push(it);
    }
    const name = value.map((v) => v.text).join(" ").replace(/\s+/g, " ").trim();
    return NAME_VALUE.test(name) ? name : null;
  }
  return null;
}

function expectedRowsOf(lines: readonly TextLine[]): number | null {
  for (const l of lines) {
    const m = SELECTED.exec(compact(l.text));
    if (m !== null) return Number(m[2]);
  }
  return null;
}

export const dailyWorkStatementParser: StatementParser = {
  id: "daily-work-statement-v1",
  detect(lines) {
    const head = compact(lines.filter((l) => l.page === 1).slice(0, 12).map((l) => l.text).join(" "));
    if (!TITLE.test(head) || !KIND.test(head)) return false;
    const first = itemsOf(lines.filter((l) => l.page === 1));
    const h = headerOf(first);
    return h !== null && layoutOf(h.columns) !== null;
  },
  parse(lines): ParsedStatement {
    const all = itemsOf(lines);
    const pages = [...new Set(all.map((i) => i.page))].sort((a, b) => a - b);
    let layout: Layout | null = null;
    let headerTop = Infinity;
    const records: StatementRecord[] = [];

    for (const p of pages) {
      let items = all.filter((i) => i.page === p);
      const h = headerOf(items);
      if (h !== null) {
        const l = layoutOf(h.columns);
        if (l !== null) {
          layout = l;
          if (p === 1) headerTop = Math.min(...items.filter((i) => compact(i.text) === "사업장명").map((i) => i.y)) - 20;
          items = items.filter((i) => i.y > h.bottom);
        }
      }
      if (layout === null) continue;
      const notes = items.filter((i) => i.text.trimStart().startsWith("※")).map((i) => i.y);
      if (notes.length > 0) items = items.filter((i) => i.y < Math.min(...notes));

      const lay: Layout = layout;
      const anchors = items.filter((i) => inCol(i, lay.serial) && SERIAL.test(compact(i.text))).sort((a, b) => a.cy - b.cy);
      if (anchors.length === 0) continue;
      const gaps = anchors.slice(1).map((a, k) => a.cy - anchors[k].cy);
      const reach = gaps.length > 0 ? median(gaps) * 0.6 : anchors[0].height * 2.5;
      const rows = anchors.map(() => ({ month: [] as Item[], name: [] as Item[] }));
      for (const it of items) {
        const col = inCol(it, lay.month) ? "month" : inCol(it, lay.name) ? "name" : null;
        if (col === null) continue;
        let best = -1;
        let dist = Infinity;
        anchors.forEach((a, k) => {
          const d = Math.abs(a.cy - it.cy);
          if (d < dist) [best, dist] = [k, d];
        });
        if (best >= 0 && dist <= reach) rows[best][col].push(it);
      }
      for (const r of rows) {
        const m = MONTH.exec(compact(cellText(r.month)));
        const mm = m === null ? 0 : Number(m[2]);
        const name = cellText(r.name);
        records.push({
          workplaceName: name === "" ? null : name,
          managementNumber: null, // not printed on this form
          businessNumber: null, // not printed on this form
          month: m !== null && mm >= 1 && mm <= 12 ? `${m[1]}-${String(mm).padStart(2, "0")}` : null,
        });
      }
    }
    return { form: "daily-work-statement-v1", subjectName: subjectNameOf(lines, headerTop), records, expectedRows: expectedRowsOf(lines) };
  },
};
