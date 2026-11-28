/**
 * Whether a workplace name may be sent to the external classifier. Conservative: anything that could be
 * personal or non-public data, or whose suitability is unclear, is kept back and the admin picks the
 * category. Only the name text is examined; the caller sends nothing but the name and a per-request ref.
 */

const MAX_SENDABLE_LENGTH = 60;
/** digit runs of 5+ (resident / phone / registration / management numbers), with or without separators */
const LONG_NUMBER = /[0-9](?:[\s.-]?[0-9]){4,}/;
const EMAIL = /[^\s@]+@[^\s@]+/;
/** words that point to personal data rather than a business name */
const PERSONAL_MARKERS = /성명|주민|생년월일|연락처|전화|휴대폰|주소|대표자|계좌/;
/** a bare 2-3 syllable Hangul word looks like a person's name (e.g. 홍길동); shops with such names are kept back too */
const PERSON_LIKE = /^[가-힣]{2,3}$/;

export type SendDecision = { send: true } | { send: false; reason: "PERSONAL_DATA_SUSPECTED" | "TOO_LONG" | "EMPTY" };

export function sendDecision(name: string, ctx: { subjectName: string | null }): SendDecision {
  const n = name.normalize("NFC").trim();
  if (n === "") return { send: false, reason: "EMPTY" };
  if ([...n].length > MAX_SENDABLE_LENGTH) return { send: false, reason: "TOO_LONG" };
  if (LONG_NUMBER.test(n) || EMAIL.test(n) || PERSONAL_MARKERS.test(n) || PERSON_LIKE.test(n.replace(/\s/g, ""))) {
    return { send: false, reason: "PERSONAL_DATA_SUSPECTED" };
  }
  const subject = ctx.subjectName?.normalize("NFC").replace(/\s/g, "") ?? "";
  if (subject.length >= 2 && n.replace(/\s/g, "").includes(subject)) return { send: false, reason: "PERSONAL_DATA_SUSPECTED" };
  return { send: true };
}
