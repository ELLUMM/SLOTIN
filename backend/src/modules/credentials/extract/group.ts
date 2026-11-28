/**
 * Groups statement rows into one draft career per workplace, with the existing identification rule
 * (shared/career/credential.ts workplaceKey: business registration number, else the workplace name) and
 * the existing month rule (normalizeMonths). Nothing is merged on a guess:
 *  - key: valid business registration number (checksum) > 사업장관리번호 > normalized workplace name;
 *    a management number is never treated as a business registration number;
 *  - rows of different keys stay apart even when the names are equal (reported as AMBIGUOUS_WORKPLACE);
 *  - a management-number row joins a business-number group only when that management number appears
 *    with exactly one valid business number elsewhere in the document;
 *  - a row without a workplace name or month is not attached to any workplace (UNASSIGNED_ROWS).
 * The work category stays null here (classification is separate); saving still runs normalizeCareers.
 */
import { normalizeBusinessNumber } from "../../../../../shared/business-number.js";
import { isMonth, MAX_CAREERS, MAX_MONTHS_PER_CAREER, MIN_MONTH, normalizeMonths } from "../../../../../shared/career/credential.js";
import type { StatementRecord } from "./statement.js";

export interface DraftCareer {
  workplaceName: string;
  /** 10 digits, only when printed and the check digit is valid */
  businessNumber: string | null;
  workCategoryCode: number | null;
  verifiedMonths: string[];
}

export type WarningCode =
  | "UNASSIGNED_ROWS"
  | "MONTH_EXCLUDED"
  | "INVALID_BUSINESS_NUMBER"
  | "AMBIGUOUS_WORKPLACE"
  | "NAME_VARIANTS"
  | "TOO_MANY_WORKPLACES"
  | "TOO_MANY_MONTHS"
  | "ROW_COUNT_MISMATCH";
export interface Warning {
  code: WarningCode;
  count: number;
}

/** trim, NFC and single spaces (the saved name is normalized again by normalizeCareers) */
export const normalizeName = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
const digits = (s: string) => s.replace(/[^0-9]/g, "");

export function groupRecords(records: readonly StatementRecord[], currentMonth: string): { careers: DraftCareer[]; warnings: Warning[] } {
  const counts = new Map<WarningCode, number>();
  const warn = (code: WarningCode, n = 1) => counts.set(code, (counts.get(code) ?? 0) + n);

  type Row = { name: string; month: string; bn: string | null; mn: string | null };
  const rows: Row[] = [];
  for (const r of records) {
    const name = r.workplaceName === null ? "" : normalizeName(r.workplaceName);
    if (name === "" || r.month === null) {
      warn("UNASSIGNED_ROWS");
      continue;
    }
    if (!isMonth(r.month) || r.month < MIN_MONTH || r.month > currentMonth) {
      warn("MONTH_EXCLUDED");
      continue;
    }
    let bn: string | null = null;
    if (r.businessNumber !== null && r.businessNumber.trim() !== "") {
      bn = normalizeBusinessNumber(r.businessNumber);
      if (bn === null) warn("INVALID_BUSINESS_NUMBER");
    }
    const mn = r.managementNumber === null ? "" : digits(r.managementNumber);
    rows.push({ name, month: r.month, bn, mn: mn === "" ? null : mn });
  }

  // a management number linked to exactly one valid business number identifies that workplace
  const bnOfMn = new Map<string, Set<string>>();
  for (const r of rows) if (r.mn && r.bn) bnOfMn.set(r.mn, (bnOfMn.get(r.mn) ?? new Set()).add(r.bn));
  const keyOf = (r: Row) => {
    if (r.bn) return `bn:${r.bn}`;
    if (r.mn) {
      const linked = bnOfMn.get(r.mn);
      return linked?.size === 1 ? `bn:${[...linked][0]}` : `mn:${r.mn}`;
    }
    return `name:${r.name}`;
  };

  const groups = new Map<string, { names: string[]; bn: string | null; months: Set<string> }>();
  for (const r of rows) {
    const key = keyOf(r);
    const g = groups.get(key) ?? { names: [], bn: key.startsWith("bn:") ? key.slice(3) : null, months: new Set<string>() };
    if (!g.names.includes(r.name)) g.names.push(r.name);
    g.months.add(r.month);
    groups.set(key, g);
  }

  // equal names under different keys are not merged: report them
  const keysOfName = new Map<string, Set<string>>();
  for (const [key, g] of groups) for (const n of g.names) keysOfName.set(n, (keysOfName.get(n) ?? new Set()).add(key));
  const ambiguous = [...keysOfName.values()].filter((k) => k.size > 1).length;
  if (ambiguous > 0) warn("AMBIGUOUS_WORKPLACE", ambiguous);

  let careers: DraftCareer[] = [];
  for (const g of groups.values()) {
    if (g.names.length > 1) warn("NAME_VARIANTS");
    let raw = [...g.months].sort();
    if (raw.length > MAX_MONTHS_PER_CAREER) {
      warn("TOO_MANY_MONTHS");
      raw = raw.slice(0, MAX_MONTHS_PER_CAREER);
    }
    const months = normalizeMonths(raw, "verifiedMonths", currentMonth); // every month was checked above
    careers.push({ workplaceName: g.names[0], businessNumber: g.bn, workCategoryCode: null, verifiedMonths: months });
  }
  if (careers.length > MAX_CAREERS) {
    warn("TOO_MANY_WORKPLACES", careers.length - MAX_CAREERS);
    careers = careers.slice(0, MAX_CAREERS);
  }
  return { careers, warnings: [...counts.entries()].map(([code, count]) => ({ code, count })) };
}
