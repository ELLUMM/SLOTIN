/**
 * RFC 8785 (JSON Canonicalization Scheme) restricted to the value types SlotIn terms use:
 * strings and plain objects of strings / objects. Everything else (numbers, booleans, null, arrays,
 * undefined, class instances) is rejected, so number serialization — the hard part of JCS — never
 * occurs: integers are carried as decimal strings by the terms layer.
 *
 * Within this subset the output is identical to general JCS:
 *  - strings are serialized exactly as ECMAScript JSON.stringify does (RFC 8785 §3.2.2.2), which for
 *    well-formed strings (ES2019+) escapes only `"`, `\` and U+0000..U+001F (\b \t \n \f \r short
 *    forms, others as \u00xx) and leaves all other characters as UTF-8;
 *  - object keys are sorted by UTF-16 code units (RFC 8785 §3.2.3), JavaScript's default sort order;
 *  - no whitespace.
 * Strings must be well-formed Unicode (no lone surrogates): JCS requires valid I-JSON text.
 * Unicode normalization (NFC) is NOT part of JCS; it is a SlotIn input rule applied before this step.
 */

export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalizationError";
  }
}

export type CanonicalValue = string | { readonly [key: string]: CanonicalValue };

/** True if `s` has no unpaired UTF-16 surrogate. */
export function isWellFormedUnicode(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializeString(s: string, path: string): string {
  if (!isWellFormedUnicode(s)) throw new CanonicalizationError(`${path}: string is not well-formed Unicode`);
  return JSON.stringify(s);
}

/** Canonical JSON text of `value` (strings and plain objects only). */
export function canonicalize(value: unknown, path = "$"): string {
  if (typeof value === "string") return serializeString(value, path);
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(); // UTF-16 code unit order
    const members = keys.map((key) => {
      const member = value[key];
      if (member === undefined) {
        throw new CanonicalizationError(`${path}.${key}: undefined value (omit the key instead)`);
      }
      return `${serializeString(key, `${path} key`)}:${canonicalize(member, `${path}.${key}`)}`;
    });
    return `{${members.join(",")}}`;
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  throw new CanonicalizationError(`${path}: unsupported value type ${kind} (only strings and plain objects)`);
}
