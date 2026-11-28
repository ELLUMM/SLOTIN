/**
 * Form parsers of 일용근로·노무제공내역서 (근로자용 / 피보험자용). A parser recognises its form from the
 * text lines and returns one record per work row: the cells as printed, nothing inferred.
 *
 * Registered: the 근로자용/피보험자용 statement (daily-work-statement.ts). Any other document is
 * UNSUPPORTED_FORM and the admin enters careers by hand.
 */
import { AppError } from "../../../http/errors.js";
import { dailyWorkStatementParser } from "./daily-work-statement.js";
import type { TextLine } from "./pdf-text.js";

/** one work row as printed; a cell the parser cannot read with certainty is null (never guessed) */
export interface StatementRecord {
  workplaceName: string | null;
  /** 사업장관리번호 (an insurance management number; never used as a business registration number) */
  managementNumber: string | null;
  /** 사업자등록번호 when the form prints one */
  businessNumber: string | null;
  /** work month as printed (normalized to YYYY-MM by the parser when unambiguous) */
  month: string | null;
}

export interface ParsedStatement {
  /** parser id, e.g. "worker-v1" */
  form: string;
  /** name of the insured person as printed, when the form shows it (filled into the admin form only) */
  subjectName: string | null;
  records: StatementRecord[];
  /** number of rows the form says it lists, when printed (checked against the rows read) */
  expectedRows?: number | null;
}

export interface StatementParser {
  id: string;
  /** true when the lines are this form (header texts); must not match other forms */
  detect(lines: readonly TextLine[]): boolean;
  parse(lines: readonly TextLine[]): ParsedStatement;
}

/** Registered form parsers. */
export const STATEMENT_PARSERS: readonly StatementParser[] = [dailyWorkStatementParser];

/** The single parser that recognises the document, else UNSUPPORTED_FORM (none or more than one). */
export function parseStatement(lines: readonly TextLine[], parsers: readonly StatementParser[]): ParsedStatement {
  const matching = parsers.filter((p) => p.detect(lines));
  if (matching.length !== 1) throw new AppError(422, "UNSUPPORTED_FORM", "The evidence is not a supported statement form");
  return matching[0].parse(lines);
}
