/**
 * Text and positions of a PDF's text layer (PDF.js, Node legacy build), in memory only. Used by the career
 * extraction (admin review aid): nothing is written to disk, the database or the logs.
 *
 * Hardening: PDF.js 6 compiles no code from fonts (no eval / new Function in the build; the old
 * isEvalSupported option is gone), no font loading into a renderer, no XFA,
 * no network (data passed as bytes; CMaps and standard fonts read from the installed package), page and
 * size limits. A scanned PDF without a text layer is reported as NO_TEXT_LAYER (no OCR).
 */
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { AppError } from "../../../http/errors.js";

/** one text run on a page, PDF user space with y growing downwards from the page top */
export interface TextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PageText {
  number: number;
  width: number;
  height: number;
  items: TextItem[];
}
/** a visual line: items whose vertical centres are close, ordered left to right */
export interface TextLine {
  page: number;
  y: number;
  items: TextItem[];
  text: string;
}

export interface PdfLimits {
  maxBytes: number;
  maxPages: number;
  timeoutMs: number;
}
export const DEFAULT_PDF_LIMITS: PdfLimits = { maxBytes: 10 * 1024 * 1024, maxPages: 50, timeoutMs: 20_000 };

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve("pdfjs-dist/package.json"));
// PDF.js in Node reads these by path; a trailing slash is required
const CMAP_DIR = `${path.join(pdfjsRoot, "cmaps")}${path.sep}`;
const FONT_DIR = `${path.join(pdfjsRoot, "standard_fonts")}${path.sep}`;

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let loaded: Promise<PdfJs> | null = null;
function pdfjs(): Promise<PdfJs> {
  loaded ??= import("pdfjs-dist/legacy/build/pdf.mjs").then((m) => {
    m.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(pdfjsRoot, "legacy", "build", "pdf.worker.mjs")).href;
    return m;
  });
  return loaded;
}

const fail = (code: string, message: string, status = 422): never => {
  throw new AppError(status, code, message);
};

/** Reads every page's text runs. Errors are AppErrors with codes only (never the document's text). */
export async function readPdfText(bytes: Uint8Array, limits: PdfLimits = DEFAULT_PDF_LIMITS): Promise<PageText[]> {
  if (bytes.byteLength > limits.maxBytes) fail("PDF_TOO_LARGE", "The evidence PDF is too large to analyse");
  const lib = await pdfjs();
  const task = lib.getDocument({
    data: new Uint8Array(bytes), // PDF.js may transfer (detach) the buffer it gets
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    stopAtErrors: true,
    cMapUrl: CMAP_DIR,
    cMapPacked: true,
    standardFontDataUrl: FONT_DIR,
    verbosity: 0,
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError(422, "PDF_TIMEOUT", "Analysing the evidence PDF took too long")), limits.timeoutMs);
  });
  try {
    return await Promise.race([read(task, limits), timeout]);
  } catch (e) {
    if (e instanceof AppError) throw e;
    const name = (e as { name?: string })?.name;
    if (name === "PasswordException") fail("PDF_ENCRYPTED", "The evidence PDF is password protected");
    return fail("PDF_UNREADABLE", "The evidence PDF could not be read");
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => {});
  }
}

async function read(task: ReturnType<PdfJs["getDocument"]>, limits: PdfLimits): Promise<PageText[]> {
  const doc = await task.promise;
  if (doc.numPages > limits.maxPages) fail("PDF_TOO_MANY_PAGES", `The evidence PDF has more than ${limits.maxPages} pages`);
  const pages: PageText[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const view = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items: TextItem[] = [];
    for (const it of content.items) {
      if (!("str" in it)) continue;
      const text = it.str.normalize("NFC");
      if (text.trim() === "") continue;
      const [, , , d, e, f] = it.transform as number[];
      const height = Math.abs(it.height || d || 0);
      // PDF space has y upwards from the bottom; convert to top-down using the item's baseline
      items.push({ text, x: e, y: view.height - f - height, width: it.width, height });
    }
    pages.push({ number: n, width: view.width, height: view.height, items });
    page.cleanup();
  }
  if (pages.every((p) => p.items.length === 0)) fail("NO_TEXT_LAYER", "The evidence PDF has no text layer (scanned image)");
  return pages;
}

/** Groups items into visual lines (vertical centres within `tolerance` of the line), top to bottom. */
export function toLines(pages: readonly PageText[], tolerance = 3): TextLine[] {
  const out: TextLine[] = [];
  for (const p of pages) {
    const sorted = [...p.items].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2) || a.x - b.x);
    let current: TextLine | null = null;
    for (const it of sorted) {
      const centre = it.y + it.height / 2;
      if (current !== null && Math.abs(centre - current.y) <= tolerance) {
        current.items.push(it);
      } else {
        current = { page: p.number, y: centre, items: [it], text: "" };
        out.push(current);
      }
    }
  }
  for (const l of out) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((i) => i.text).join(" ").replace(/\s+/g, " ").trim();
  }
  return out;
}
