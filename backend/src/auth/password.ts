/**
 * Password rules and bcrypt hashing (stage 8).
 *  - at least 15 characters (Unicode code points), at most 72 bytes in UTF-8: bcrypt only uses the first
 *    72 bytes, so longer input is rejected instead of being silently truncated
 *  - no composition rules; the password is used exactly as typed (no trim, no case change)
 *  - bcrypt cost 12; the plain password is never stored, logged or returned
 */
import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";

export const BCRYPT_COST = 12;
export const PASSWORD_MIN_CHARS = 15;
export const PASSWORD_MAX_BYTES = 72;

/** Problem with a new password, or null when it satisfies the rules. */
export function passwordProblem(password: string): string | null {
  if ([...password].length < PASSWORD_MIN_CHARS) return `must be at least ${PASSWORD_MIN_CHARS} characters`;
  if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) return `must be at most ${PASSWORD_MAX_BYTES} bytes in UTF-8`;
  return null;
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_COST);
}

let dummyHash: Promise<string> | undefined;

/**
 * Compares a login password with the stored hash. Without a user (unknown email) or with input bcrypt
 * cannot compare faithfully (over 72 bytes), a comparison against a dummy hash of the same cost still
 * runs, so the response time does not reveal whether the email exists. Returns false in those cases.
 */
export async function verifyPassword(password: string, storedHash: string | null): Promise<boolean> {
  dummyHash ??= hashPassword(randomBytes(32).toString("hex"));
  const comparable = Buffer.byteLength(password, "utf8") <= PASSWORD_MAX_BYTES;
  if (storedHash === null || !comparable) {
    await bcrypt.compare(comparable ? password : "", await dummyHash);
    return false;
  }
  return bcrypt.compare(password, storedHash);
}
