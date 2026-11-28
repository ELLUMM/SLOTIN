/**
 * Career extraction (admin review aid, 2026-11-29): evidence PDF -> draft careers for the admin form.
 *
 *   PDF bytes -> text lines (pdf-text) -> form rows (statement parser) -> one draft per workplace (group)
 *   -> work category of the names that may leave the backend (pii + classifier) -> draft
 *
 * Everything happens in memory for one request: no database write, no file, no log of the document or the
 * results. The draft fills the admin form; only the admin's save / approval stores anything, through the
 * existing validation (normalizeCareers).
 */
import { formatBusinessNumber } from "../../../../../shared/business-number.js";
import { currentKstMonth } from "../../../../../shared/career/credential.js";
import type { Category, WorkplaceClassifier } from "./classifier.js";
import { groupRecords, normalizeName, type Warning } from "./group.js";
import { DEFAULT_PDF_LIMITS, type PdfLimits, readPdfText, toLines } from "./pdf-text.js";
import { sendDecision } from "./pii.js";
import { parseStatement, type StatementParser } from "./statement.js";

export interface ExtractionDeps {
  /** null = no classification (no API key); the extraction still returns the careers */
  classifier: WorkplaceClassifier | null;
  parsers: readonly StatementParser[];
  now: () => number;
  pdfLimits?: PdfLimits;
}

/** where a draft's category came from */
export type CategorySource =
  | "LLM" // classified from the name
  | "UNDETERMINED" // the model could not tell from the name (left for the admin)
  | "NOT_SENT" // name kept back (possible personal / non-public data)
  | "UNCLASSIFIED"; // classification off or failed

export interface CareerDraft {
  form: string;
  subjectName: string | null;
  careers: {
    workplaceName: string;
    /** "123-45-67890" when printed and valid; never a management number */
    businessNumber: string | null;
    workCategoryCode: Category | null;
    verifiedMonths: string[];
    categorySource: CategorySource;
  }[];
  classification: {
    status: "OK" | "DISABLED" | "NOT_NEEDED" | "QUOTA_EXCEEDED" | "FAILED" | "TIMEOUT" | "INVALID_RESPONSE";
    model: string | null;
    sent: number;
    notSent: number;
  };
  warnings: Warning[];
}

export async function extractCareerDraft(pdf: Uint8Array, deps: ExtractionDeps): Promise<CareerDraft> {
  const lines = toLines(await readPdfText(pdf, deps.pdfLimits ?? DEFAULT_PDF_LIMITS));
  const statement = parseStatement(lines, deps.parsers);
  const subjectName = statement.subjectName === null ? null : normalizeName(statement.subjectName) || null;
  const { careers, warnings } = groupRecords(statement.records, currentKstMonth(deps.now()));
  // the form states how many rows it lists: a different count means rows were missed or misread
  if (statement.expectedRows != null && statement.expectedRows !== statement.records.length) {
    warnings.push({ code: "ROW_COUNT_MISMATCH", count: Math.abs(statement.expectedRows - statement.records.length) });
  }

  // per-request refs; only names that pass the personal-data check are sent
  const sendable: { ref: string; index: number; name: string }[] = [];
  const notSent = new Set<number>();
  careers.forEach((c, index) => {
    if (sendDecision(c.workplaceName, { subjectName }).send) sendable.push({ ref: `w${sendable.length + 1}`, index, name: c.workplaceName });
    else notSent.add(index);
  });

  let status: CareerDraft["classification"]["status"] = deps.classifier === null ? "DISABLED" : sendable.length === 0 ? "NOT_NEEDED" : "OK";
  let categories = new Map<string, Category | null>();
  if (deps.classifier !== null && sendable.length > 0) {
    const outcome = await deps.classifier.classify(sendable.map(({ ref, name }) => ({ ref, name })));
    status = outcome.status;
    if (outcome.status === "OK") categories = outcome.categories;
  }
  const refOf = new Map(sendable.map((s) => [s.index, s.ref]));
  return {
    form: statement.form,
    subjectName,
    careers: careers.map((c, i) => {
      const ref = refOf.get(i);
      const category = ref !== undefined && status === "OK" ? (categories.get(ref) ?? null) : null;
      const categorySource: CategorySource = notSent.has(i) ? "NOT_SENT" : status !== "OK" ? "UNCLASSIFIED" : category === null ? "UNDETERMINED" : "LLM";
      return {
        workplaceName: c.workplaceName,
        businessNumber: c.businessNumber === null ? null : formatBusinessNumber(c.businessNumber),
        workCategoryCode: category,
        verifiedMonths: c.verifiedMonths,
        categorySource,
      };
    }),
    classification: { status, model: deps.classifier?.model ?? null, sent: deps.classifier !== null ? sendable.length : 0, notSent: notSent.size },
    warnings,
  };
}
