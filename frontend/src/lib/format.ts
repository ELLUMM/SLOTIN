/** Display formatting shared by the screens (no business rules). */
import { formatUnits } from "ethers";
import { estimatedChainNow } from "./chain-clock.ts";

/** "60" / "12.5" SLOT amount from wei (string or bigint) */
export const slotAmount = (wei: string | bigint | null | undefined) => {
  if (wei === null || wei === undefined) return "-";
  const v = formatUnits(BigInt(wei), 18);
  return v.endsWith(".0") ? v.slice(0, -2) : v;
};

/** Whole-SLOT balance with thousands separators ("6,350"); fractions are kept as written ("6,350.5"). */
export const slotBalance = (wei: bigint) => {
  const [whole, frac] = slotAmount(wei).split(".");
  return `${BigInt(whole).toLocaleString("ko-KR")}${frac ? `.${frac}` : ""}`;
};

export const shortAddr = (a: string | null | undefined) => (a ? `${a.slice(0, 6)}···${a.slice(-4)}` : "-");
/** "now" of countdowns and display states: the estimated chain time (lib/chain-clock.ts), never used for gating */
export const nowSec = () => estimatedChainNow();

const WEEK = ["일", "월", "화", "수", "목", "금", "토"];
const pad = (n: number) => String(n).padStart(2, "0");
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** "오늘", "내일", "11.29 (토)" */
export function dayLabel(d: Date, now = new Date()): string {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (dayKey(d) === dayKey(now)) return "오늘";
  if (dayKey(d) === dayKey(tomorrow)) return "내일";
  return `${d.getMonth() + 1}.${d.getDate()} (${WEEK[d.getDay()]})`;
}

/** "오늘 18:00 – 22:00 (4시간)", "오늘 22:00 – 내일 06:00 (8시간)" */
export function workRange(startSec: string | number | bigint, endSec: string | number | bigint): string {
  const s = new Date(Number(startSec) * 1000);
  const e = new Date(Number(endSec) * 1000);
  const minutes = Math.round((e.getTime() - s.getTime()) / 60000);
  const dur = minutes < 60 ? `${minutes}분` : `${Math.round((minutes / 60) * 10) / 10}시간`;
  const end = dayKey(s) === dayKey(e) ? hm(e) : `${dayLabel(e)} ${hm(e)}`;
  return `${dayLabel(s)} ${hm(s)} – ${end} (${dur})`;
}

/** "2026.11.28 14:05" */
export function dateTime(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "-";
  const d = typeof v === "string" && !/^\d+$/.test(v) ? new Date(v) : new Date(Number(v) * 1000);
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${hm(d)}`;
}
export const dateOnly = (v: string | null | undefined) => (v ? dateTime(v).slice(0, 10) : "-");

/** "3시간 20분", "1일 2시간", "45분"; null when the time has passed */
export function timeLeft(targetSec: number | string | bigint, now = nowSec()): string | null {
  const left = Number(targetSec) - now;
  if (left <= 0) return null;
  const m = Math.floor(left / 60);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  if (d > 0) return h > 0 ? `${d}일 ${h}시간` : `${d}일`;
  if (h > 0) return mm > 0 ? `${h}시간 ${mm}분` : `${h}시간`;
  return `${Math.max(mm, 1)}분`;
}

/** Display-only urgency badge (decided 2026-11-28): work starting within 3 hours. */
export function urgentLabel(startSec: number | string, now = nowSec()): string | null {
  const left = Number(startSec) - now;
  if (left <= 0 || left > 3 * 3600) return null;
  return left < 3600 ? `긴급 · ${Math.max(1, Math.floor(left / 60))}분 뒤 시작` : `긴급 · ${Math.floor(left / 3600)}시간 뒤 시작`;
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
