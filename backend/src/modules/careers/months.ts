/**
 * External career months from APPROVED submissions (stage 9 policy). This is an aggregate over
 * admin-approved evidence only; it is not a certified career. Later hiring conditions are to be checked
 * against the blockchain-based career credential, not this value.
 *  - per work category
 *  - within the same business registration number, overlapping or repeated days count once
 *  - different business numbers are summed even when their periods overlap
 *  - start and end dates are both included (KST calendar dates)
 *  - months = floor(total days / 30)
 */
import { dayNumber } from "./dates.js";

export interface CareerPeriod {
  businessNumber: string;
  workCategoryCode: number;
  startDate: string;
  endDate: string;
}

export interface CategoryCareer {
  workCategoryCode: number;
  /** recognised days (after removing overlaps within the same workplace) */
  days: number;
  months: number;
  /** distinct business numbers counted */
  workplaces: number;
}

/** Totals per work category, sorted by category code. Callers pass APPROVED careers only. */
export function careerMonths(careers: readonly CareerPeriod[]): CategoryCareer[] {
  const byCategory = new Map<number, Map<string, [number, number][]>>();
  for (const c of careers) {
    const start = dayNumber(c.startDate);
    const end = dayNumber(c.endDate);
    if (start === null || end === null || end < start) throw new Error(`invalid career period ${c.startDate}..${c.endDate}`);
    const byWorkplace = byCategory.get(c.workCategoryCode) ?? new Map<string, [number, number][]>();
    byCategory.set(c.workCategoryCode, byWorkplace);
    const list = byWorkplace.get(c.businessNumber) ?? [];
    byWorkplace.set(c.businessNumber, list);
    list.push([start, end]);
  }
  return [...byCategory.entries()]
    .sort(([a], [b]) => a - b)
    .map(([workCategoryCode, byWorkplace]) => {
      let days = 0;
      for (const periods of byWorkplace.values()) days += unionDays(periods);
      return { workCategoryCode, days, months: Math.floor(days / 30), workplaces: byWorkplace.size };
    });
}

/** Number of distinct days covered by inclusive [start, end] day ranges. */
function unionDays(periods: [number, number][]): number {
  const sorted = [...periods].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (const [s, e] of sorted.slice(1)) {
    if (s <= curEnd + 1) curEnd = Math.max(curEnd, e);
    else {
      total += curEnd - curStart + 1;
      [curStart, curEnd] = [s, e];
    }
  }
  return total + curEnd - curStart + 1;
}
