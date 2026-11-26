/** Calendar dates in Korea time (KST, UTC+9, no daylight saving), written YYYY-MM-DD. */
const KST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 86_400_000;

/** Today's date in Korea for a server time in milliseconds. */
export const todayKst = (nowMs: number) => new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);

/** Day number (days since 1970-01-01) of a YYYY-MM-DD date, or null if it is not a real calendar date. */
export function dayNumber(date: string): number | null {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(date);
  if (m === null) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (y < 1900 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return t / DAY_MS;
}
