/**
 * SlotIn work terms v1: input validation, normalization and termsHash (DECISIONS.md §9-4).
 * Used by the backend (activation / integrity checks) and the frontend (employer and worker compute
 * the hash themselves). No dependencies: the caller passes a keccak256 function (e.g. ethers').
 *
 * Fields (only these; no dress code, belongings, other conditions or attachments):
 *   schemaVersion, chainId, escrow, employer, wage, workStart, workEnd, workCategoryCode,
 *   workplaceName, workLocation, title, breakMinutes (optional), qualification
 *   { externalMonthsMin, slotinCountMin, combine "AND" | "OR", recentWorkWithinDays (optional) },
 *   duties (optional), salt
 * Representation (applied here, before JCS):
 *   - integers as normalized decimal strings ("0", no sign, no leading zeros); times are UTC Unix seconds
 *   - addresses and salt as lowercase 0x-hex; salt is 32 random bytes
 *   - text: line breaks -> "\n", leading / trailing whitespace removed, then Unicode NFC
 *   - an optional field that is not entered is omitted (the key is absent). `null` and empty strings
 *     are not accepted as input values: "not entered" means the field is not passed at all.
 *     breakMinutes "0" (no break) is therefore different from an omitted breakMinutes (unspecified).
 * termsHash = keccak256(UTF-8 bytes of the RFC 8785 canonical JSON of the document).
 */
import { canonicalize, isWellFormedUnicode } from "./canonical.js";

export const TERMS_SCHEMA_VERSION = "1";
/** Work category codes 1..5 (1 cafe, 2 restaurant, 3 convenience store, 4 general retail, 5 other). */
export const MAX_WORK_CATEGORY_CODE = 5n;
const UINT64_MAX = 2n ** 64n - 1n;
const UINT256_MAX = 2n ** 256n - 1n;

export class TermsValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`${field}: ${message}`);
    this.name = "TermsValidationError";
  }
}

export type IntegerInput = bigint | number | string;

export interface TermsInput {
  chainId: IntegerInput;
  escrow: string;
  employer: string;
  wage: IntegerInput;
  workStart: IntegerInput;
  workEnd: IntegerInput;
  workCategoryCode: IntegerInput;
  workplaceName: string;
  workLocation: string;
  title: string;
  breakMinutes?: IntegerInput;
  qualification: {
    externalMonthsMin: IntegerInput;
    slotinCountMin: IntegerInput;
    combine: "AND" | "OR";
    recentWorkWithinDays?: IntegerInput;
  };
  duties?: string;
  salt: string;
}

/** Normalized terms, every value a string; ready for canonicalization. */
export interface TermsDocument {
  schemaVersion: string;
  chainId: string;
  escrow: string;
  employer: string;
  wage: string;
  workStart: string;
  workEnd: string;
  workCategoryCode: string;
  workplaceName: string;
  workLocation: string;
  title: string;
  breakMinutes?: string;
  qualification: {
    externalMonthsMin: string;
    slotinCountMin: string;
    combine: "AND" | "OR";
    recentWorkWithinDays?: string;
  };
  duties?: string;
  salt: string;
}

const TOP_KEYS = new Set([
  "schemaVersion",
  "chainId",
  "escrow",
  "employer",
  "wage",
  "workStart",
  "workEnd",
  "workCategoryCode",
  "workplaceName",
  "workLocation",
  "title",
  "breakMinutes",
  "qualification",
  "duties",
  "salt",
]);
const QUALIFICATION_KEYS = new Set(["externalMonthsMin", "slotinCountMin", "combine", "recentWorkWithinDays"]);

function rejectUnknownKeys(obj: object, allowed: Set<string>, path: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new TermsValidationError(`${path}${key}`, "unknown field");
  }
}

/** Parses a non-negative integer from bigint, safe integer number or normalized decimal string. */
export function toUint(value: unknown, field: string, max: bigint): bigint {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TermsValidationError(field, "must be a safe integer");
    n = BigInt(value);
  } else if (typeof value === "string") {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new TermsValidationError(field, "must be a decimal integer string without sign, spaces or leading zeros");
    }
    n = BigInt(value);
  } else {
    throw new TermsValidationError(field, `must be an integer, got ${value === null ? "null" : typeof value}`);
  }
  if (n < 0n) throw new TermsValidationError(field, "must not be negative");
  if (n > max) throw new TermsValidationError(field, "out of range");
  return n;
}

function hex(value: unknown, field: string, bytes: number): string {
  if (typeof value !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    throw new TermsValidationError(field, `must be 0x followed by ${bytes * 2} hex digits`);
  }
  return value.toLowerCase();
}

function address(value: unknown, field: string): string {
  const a = hex(value, field, 20);
  if (/^0x0{40}$/.test(a)) throw new TermsValidationError(field, "must not be the zero address");
  return a;
}

/** SlotIn text rule: line breaks -> \n, trim, then NFC. Rejects non-strings, ill-formed Unicode and empty text. */
export function normalizeText(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TermsValidationError(field, `must be a string, got ${value === null ? "null" : typeof value}`);
  }
  if (!isWellFormedUnicode(value)) throw new TermsValidationError(field, "is not well-formed Unicode");
  const text = value.replace(/\r\n?/g, "\n").trim().normalize("NFC");
  if (text.length === 0) throw new TermsValidationError(field, "must not be empty (omit an optional field instead)");
  return text;
}

/** Validates and normalizes the input into the v1 terms document. */
export function buildTermsDocument(input: TermsInput): TermsDocument {
  if (typeof input !== "object" || input === null) throw new TermsValidationError("terms", "must be an object");
  rejectUnknownKeys(input, TOP_KEYS, "");
  const q = input.qualification as unknown;
  if (typeof q !== "object" || q === null || Array.isArray(q)) {
    throw new TermsValidationError("qualification", "must be an object");
  }
  rejectUnknownKeys(q, QUALIFICATION_KEYS, "qualification.");
  const qual = q as TermsInput["qualification"];
  const raw = input as unknown as Record<string, unknown>;
  if ("schemaVersion" in raw && raw.schemaVersion !== TERMS_SCHEMA_VERSION) {
    throw new TermsValidationError("schemaVersion", `unsupported (expected "${TERMS_SCHEMA_VERSION}")`);
  }

  const chainId = toUint(input.chainId, "chainId", UINT64_MAX);
  if (chainId === 0n) throw new TermsValidationError("chainId", "must be positive");
  const wage = toUint(input.wage, "wage", UINT256_MAX);
  if (wage === 0n) throw new TermsValidationError("wage", "must be positive");
  const workStart = toUint(input.workStart, "workStart", UINT64_MAX);
  const workEnd = toUint(input.workEnd, "workEnd", UINT64_MAX);
  if (workEnd <= workStart) throw new TermsValidationError("workEnd", "must be after workStart");
  const category = toUint(input.workCategoryCode, "workCategoryCode", UINT64_MAX);
  if (category < 1n || category > MAX_WORK_CATEGORY_CODE) {
    throw new TermsValidationError("workCategoryCode", `must be 1..${MAX_WORK_CATEGORY_CODE}`);
  }
  if (qual.combine !== "AND" && qual.combine !== "OR") {
    throw new TermsValidationError("qualification.combine", 'must be "AND" or "OR"');
  }

  const doc: TermsDocument = {
    schemaVersion: TERMS_SCHEMA_VERSION,
    chainId: chainId.toString(),
    escrow: address(input.escrow, "escrow"),
    employer: address(input.employer, "employer"),
    wage: wage.toString(),
    workStart: workStart.toString(),
    workEnd: workEnd.toString(),
    workCategoryCode: category.toString(),
    workplaceName: normalizeText(input.workplaceName, "workplaceName"),
    workLocation: normalizeText(input.workLocation, "workLocation"),
    title: normalizeText(input.title, "title"),
    qualification: {
      externalMonthsMin: toUint(qual.externalMonthsMin, "qualification.externalMonthsMin", UINT64_MAX).toString(),
      slotinCountMin: toUint(qual.slotinCountMin, "qualification.slotinCountMin", UINT64_MAX).toString(),
      combine: qual.combine,
    },
    salt: hex(input.salt, "salt", 32),
  };
  // optional fields: absent when not entered; present values are validated like any other
  if ("breakMinutes" in raw) doc.breakMinutes = toUint(raw.breakMinutes, "breakMinutes", UINT64_MAX).toString();
  if ("recentWorkWithinDays" in (q as object)) {
    doc.qualification.recentWorkWithinDays = toUint(
      qual.recentWorkWithinDays,
      "qualification.recentWorkWithinDays",
      UINT64_MAX,
    ).toString();
  }
  if ("duties" in raw) doc.duties = normalizeText(raw.duties, "duties");
  return doc;
}

/** RFC 8785 canonical JSON text of a terms document. */
export function canonicalTermsJson(doc: TermsDocument): string {
  return canonicalize(doc);
}

/**
 * Re-validates a stored canonical terms text (e.g. JobPosting.termsJson) and returns the document.
 * Throws if the text is not exactly the canonical form of a valid v1 document.
 */
export function parseCanonicalTerms(json: string): TermsDocument {
  const parsed = JSON.parse(json) as TermsInput;
  const doc = buildTermsDocument(parsed);
  if (canonicalTermsJson(doc) !== json) throw new TermsValidationError("terms", "stored text is not in canonical form");
  return doc;
}

/** keccak256 over bytes, returning 0x-hex (e.g. `(b) => ethers.keccak256(b)`). */
export type Keccak256 = (data: Uint8Array) => string;

/** termsHash = keccak256(UTF-8(canonical JSON)), lowercase 0x-hex. */
export function computeTermsHash(doc: TermsDocument, keccak256: Keccak256): string {
  return keccak256(new TextEncoder().encode(canonicalTermsJson(doc))).toLowerCase();
}

/** 32 random bytes as lowercase 0x-hex (Web Crypto; available in Node 22 and browsers). */
export function generateSalt(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
