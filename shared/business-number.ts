/**
 * Korean business registration number (사업자등록번호): 10 digits, written 123-45-67890. Only the format
 * and the check digit are validated. There is no authenticity lookup with the tax office (out of scope):
 * a number that passes the checksum may still not belong to a real or active business. The admin checks
 * it against the submitted evidence.
 */
const WEIGHTS = [1, 3, 7, 1, 3, 7, 1, 3, 5] as const;

/** True if the 10-digit string has a valid check digit. */
export function hasValidCheckDigit(digits: string): boolean {
  if (!/^[0-9]{10}$/.test(digits)) return false;
  const d = [...digits].map(Number);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += d[i] * WEIGHTS[i];
  sum += Math.floor((d[8] * 5) / 10);
  return (10 - (sum % 10)) % 10 === d[9];
}

/** "123-45-67891" or "1234567891" -> "1234567891"; null if the format or the check digit is wrong. */
export function normalizeBusinessNumber(input: string): string | null {
  const m = /^([0-9]{3})-?([0-9]{2})-?([0-9]{5})$/.exec(input.trim());
  if (m === null) return null;
  const digits = m[1] + m[2] + m[3];
  return hasValidCheckDigit(digits) ? digits : null;
}

/** "1234567891" -> "123-45-67891" (display). */
export const formatBusinessNumber = (digits: string) => `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
