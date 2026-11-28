/**
 * SlotIn career credential v1 (DECISIONS.md §15.3, §15.4): the JSON document an admin's review produces,
 * its validation, the month aggregation and the on-chain months encoding. Used by the backend (building
 * the document at issuance), the worker's wallet and the external verifier (re-validation and
 * re-aggregation). No dependencies: the caller passes a keccak256 function (e.g. ethers').
 *
 * Document (all values are strings; arrays are not used so the shared JCS subset applies unchanged):
 *   schema "slotin-career-credential", schemaVersion "1", aggregation "verified-months-v1",
 *   chainId, contract, owner, version, subjectName,
 *   careers { "1": { workplaceName, businessNumber?, workCategoryCode, jobTitle?, verifiedMonths }, "2": ... },
 *   evidence { cid, sha256 }, summary { "1".."5": months }, reviewedAt, salt
 * Rules:
 *   - careers keys are "1".."n" in input order; verifiedMonths is "YYYY-MM" ascending, no duplicates,
 *     comma separated; an optional field that is not entered is omitted
 *   - text: line breaks -> "\n", trimmed, NFC; addresses, hashes and salt lowercase 0x-hex
 *   - recognised months per work category = number of distinct (workplace key, month) pairs, where the
 *     workplace key is the business registration number when present, else the normalized workplace name.
 *     The same month at the same workplace counts once; different workplaces count separately.
 *   - summary must equal the aggregation of careers; at least one month in total
 * credentialHash = keccak256(UTF-8 bytes of the RFC 8785 canonical JSON). The stored / encrypted file is
 * exactly that canonical text.
 */
import { normalizeBusinessNumber } from "../business-number.js";
import { canonicalize } from "../terms/canonical.js";
import { type Keccak256, normalizeText, TermsValidationError, toUint } from "../terms/terms.js";

export const CREDENTIAL_SCHEMA = "slotin-career-credential";
export const CREDENTIAL_SCHEMA_VERSION = "1";
export const AGGREGATION_RULE = "verified-months-v1";
export const WORK_CATEGORY_CODES = [1, 2, 3, 4, 5] as const;
export const MIN_MONTH = "2000-01";
export const MAX_CAREERS = 100;
export const MAX_MONTHS_PER_CAREER = 600;
export const MAX_TEXT_LENGTH = 100;
const UINT32_MAX = 2n ** 32n - 1n;
const UINT16_MAX = 0xffff;

export class CredentialValidationError extends TermsValidationError {
  constructor(field: string, message: string) {
    super(field, message);
    this.name = "CredentialValidationError";
  }
}

export interface CareerInput {
  workplaceName: string;
  /** "123-45-67890" or 10 digits; omit when the document does not show it */
  businessNumber?: string;
  workCategoryCode: number | string;
  jobTitle?: string;
  /** "YYYY-MM" months with a confirmed work record (any order; duplicates are merged) */
  verifiedMonths: readonly string[];
}

export interface CredentialInput {
  chainId: bigint | number | string;
  contract: string;
  owner: string;
  version: bigint | number | string;
  subjectName: string;
  careers: readonly CareerInput[];
  evidence: { cid: string; sha256: string };
  /** ISO 8601 UTC timestamp of the admin's approval (Date.toISOString()) */
  reviewedAt: string;
  salt: string;
}

export interface CareerEntry {
  workplaceName: string;
  businessNumber?: string;
  workCategoryCode: string;
  jobTitle?: string;
  verifiedMonths: string;
}

export interface CredentialDocument {
  schema: string;
  schemaVersion: string;
  aggregation: string;
  chainId: string;
  contract: string;
  owner: string;
  version: string;
  subjectName: string;
  careers: Record<string, CareerEntry>;
  evidence: { cid: string; sha256: string };
  summary: Record<string, string>;
  reviewedAt: string;
  salt: string;
}

/** Recognised months per work category, index 0 = category 1. */
export type Months = [number, number, number, number, number];

const fail = (field: string, message: string): never => {
  throw new CredentialValidationError(field, message);
};

function text(value: unknown, field: string): string {
  let t: string;
  try {
    t = normalizeText(value, field);
  } catch (e) {
    throw new CredentialValidationError(field, (e as Error).message.replace(`${field}: `, ""));
  }
  if ([...t].length > MAX_TEXT_LENGTH) fail(field, `must be at most ${MAX_TEXT_LENGTH} characters`);
  return t;
}

function hex(value: unknown, field: string, bytes: number): string {
  if (typeof value !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    fail(field, `must be 0x followed by ${bytes * 2} hex digits`);
  }
  return (value as string).toLowerCase();
}

function address(value: unknown, field: string): string {
  const a = hex(value, field, 20);
  if (/^0x0{40}$/.test(a)) fail(field, "must not be the zero address");
  return a;
}

function uint(value: unknown, field: string, max: bigint, min = 0n): string {
  let n: bigint;
  try {
    n = toUint(value, field, max);
  } catch (e) {
    throw new CredentialValidationError(field, (e as Error).message.replace(`${field}: `, ""));
  }
  if (n < min) fail(field, `must be at least ${min}`);
  return n.toString();
}

/** True if `m` is a real "YYYY-MM" month. */
export const isMonth = (m: unknown): m is string => typeof m === "string" && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(m);

/** Current month in Korea time (UTC+9, no daylight saving) as "YYYY-MM". */
export const currentKstMonth = (nowMs: number) => new Date(nowMs + 9 * 3600 * 1000).toISOString().slice(0, 7);

function months(value: unknown, field: string, currentMonth?: string): string[] {
  if (!Array.isArray(value)) fail(field, "must be a list of YYYY-MM months");
  const list = value as unknown[];
  for (const m of list) {
    if (!isMonth(m)) fail(field, `invalid month ${JSON.stringify(m)} (YYYY-MM)`);
    if ((m as string) < MIN_MONTH) fail(field, `month ${m} is before ${MIN_MONTH}`);
    if (currentMonth !== undefined && (m as string) > currentMonth) fail(field, `month ${m} is in the future (now ${currentMonth})`);
  }
  const sorted = [...new Set(list as string[])].sort();
  if (sorted.length === 0) fail(field, "needs at least one month");
  if (sorted.length > MAX_MONTHS_PER_CAREER) fail(field, `at most ${MAX_MONTHS_PER_CAREER} months`);
  return sorted;
}

/**
 * The month rule of a career (YYYY-MM, from MIN_MONTH, not after `currentMonth`, de-duplicated and sorted),
 * exported unchanged for drafts that have no work category yet (career extraction). Throws like the
 * validation of a full career.
 */
export const normalizeMonths = (value: unknown, field: string, currentMonth?: string): string[] => months(value, field, currentMonth);

function category(value: unknown, field: string): string {
  const c = typeof value === "number" ? String(value) : value;
  if (typeof c !== "string" || !/^[1-5]$/.test(c)) fail(field, "must be a work category code 1-5");
  return c as string;
}

function only(obj: unknown, keys: readonly string[], field: string, required: readonly string[] = keys) {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) fail(field, "must be an object");
  for (const k of Object.keys(obj as object)) if (!keys.includes(k)) fail(`${field}.${k}`, "unknown field");
  for (const k of required) if ((obj as Record<string, unknown>)[k] === undefined) fail(`${field}.${k}`, "is required");
}

/** Workplace key used for de-duplication: business number when present, else the normalized name. */
export const workplaceKey = (c: { workplaceName: string; businessNumber?: string }) =>
  c.businessNumber !== undefined ? `bn:${c.businessNumber}` : `name:${c.workplaceName}`;

/** Recognised months per work category from normalized careers. */
export function aggregateMonths(careers: readonly { workplaceName: string; businessNumber?: string; workCategoryCode: string; verifiedMonths: string }[]): Months {
  const sets = WORK_CATEGORY_CODES.map(() => new Set<string>());
  for (const c of careers) {
    const set = sets[Number(c.workCategoryCode) - 1];
    for (const m of c.verifiedMonths.split(",")) set.add(`${workplaceKey(c)}|${m}`);
  }
  return sets.map((s) => s.size) as Months;
}

function normalizeCareer(input: unknown, field: string, currentMonth?: string): CareerEntry {
  only(input, ["workplaceName", "businessNumber", "workCategoryCode", "jobTitle", "verifiedMonths"], field, [
    "workplaceName",
    "workCategoryCode",
    "verifiedMonths",
  ]);
  const c = input as CareerInput;
  const entry: CareerEntry = {
    workplaceName: text(c.workplaceName, `${field}.workplaceName`),
    workCategoryCode: category(c.workCategoryCode, `${field}.workCategoryCode`),
    verifiedMonths: months(c.verifiedMonths, `${field}.verifiedMonths`, currentMonth).join(","),
  };
  if (c.businessNumber !== undefined) {
    const bn = typeof c.businessNumber === "string" ? normalizeBusinessNumber(c.businessNumber) : null;
    if (bn === null) fail(`${field}.businessNumber`, "invalid business registration number (format or check digit)");
    entry.businessNumber = bn as string;
  }
  if (c.jobTitle !== undefined) entry.jobTitle = text(c.jobTitle, `${field}.jobTitle`);
  return entry;
}

/** Validates and normalizes admin-entered careers (same rules as in the document). */
export function normalizeCareers(careers: readonly CareerInput[], currentMonth?: string): CareerEntry[] {
  if (!Array.isArray(careers) || careers.length === 0) fail("careers", "needs at least one career");
  if (careers.length > MAX_CAREERS) fail("careers", `at most ${MAX_CAREERS} careers`);
  return careers.map((c, i) => normalizeCareer(c, `careers[${i}]`, currentMonth));
}

/**
 * Months that appear at the same workplace under more than one work category (DECISIONS.md §15.3: allowed
 * only after the admin confirms the evidence shows each category). Returns "workplace key|month" entries.
 */
export function crossCategoryMonths(careers: readonly CareerEntry[]): string[] {
  const seen = new Map<string, Set<string>>();
  for (const c of careers) {
    for (const m of c.verifiedMonths.split(",")) {
      const key = `${workplaceKey(c)}|${m}`;
      const cats = seen.get(key) ?? new Set<string>();
      cats.add(c.workCategoryCode);
      seen.set(key, cats);
    }
  }
  return [...seen.entries()].filter(([, cats]) => cats.size > 1).map(([k]) => k);
}

/**
 * Validates and normalizes the input into a v1 credential document. `currentMonth` ("YYYY-MM", Korea
 * time) rejects future months; pass it when building, omit it when re-validating an older document.
 */
export function buildCredential(input: CredentialInput, currentMonth?: string): CredentialDocument {
  only(input, ["chainId", "contract", "owner", "version", "subjectName", "careers", "evidence", "reviewedAt", "salt"], "credential");
  if (currentMonth !== undefined && !isMonth(currentMonth)) fail("currentMonth", "must be YYYY-MM");
  if (!Array.isArray(input.careers) || input.careers.length === 0) fail("careers", "needs at least one career");
  if (input.careers.length > MAX_CAREERS) fail("careers", `at most ${MAX_CAREERS} careers`);
  const careers: Record<string, CareerEntry> = {};
  input.careers.forEach((c, i) => {
    careers[String(i + 1)] = normalizeCareer(c, `careers[${i}]`, currentMonth);
  });
  only(input.evidence, ["cid", "sha256"], "evidence");
  const cid = input.evidence.cid;
  if (typeof cid !== "string" || !/^[A-Za-z0-9]{10,100}$/.test(cid)) fail("evidence.cid", "must be an IPFS CID (10-100 alphanumeric characters)");
  if (typeof input.reviewedAt !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(input.reviewedAt)) {
    fail("reviewedAt", "must be an ISO 8601 UTC timestamp (YYYY-MM-DDTHH:MM:SS.sssZ)");
  }
  const total = aggregateMonths(Object.values(careers));
  total.forEach((n, i) => {
    if (n > UINT16_MAX) fail(`summary.${i + 1}`, "exceeds the on-chain limit (65535)");
  });
  if (total.every((n) => n === 0)) fail("careers", "needs at least one recognised month");
  return {
    schema: CREDENTIAL_SCHEMA,
    schemaVersion: CREDENTIAL_SCHEMA_VERSION,
    aggregation: AGGREGATION_RULE,
    chainId: uint(input.chainId, "chainId", 2n ** 64n - 1n, 1n),
    contract: address(input.contract, "contract"),
    owner: address(input.owner, "owner"),
    version: uint(input.version, "version", UINT32_MAX, 1n),
    subjectName: text(input.subjectName, "subjectName"),
    careers,
    evidence: { cid, sha256: hex(input.evidence.sha256, "evidence.sha256", 32) },
    summary: Object.fromEntries(total.map((n, i) => [String(i + 1), String(n)])),
    reviewedAt: input.reviewedAt,
    salt: hex(input.salt, "salt", 32),
  };
}

/** RFC 8785 canonical JSON text of a credential document (the exact bytes that are hashed and encrypted). */
export const canonicalCredentialJson = (doc: CredentialDocument) => canonicalize(doc);

/** credentialHash = keccak256(UTF-8(canonical JSON)), lowercase 0x-hex. */
export const computeCredentialHash = (doc: CredentialDocument, keccak256: Keccak256) =>
  keccak256(new TextEncoder().encode(canonicalCredentialJson(doc))).toLowerCase();

/** The document's careers as builder input (for re-validation). */
function toInput(doc: CredentialDocument): CredentialInput {
  only(doc, ["schema", "schemaVersion", "aggregation", "chainId", "contract", "owner", "version", "subjectName", "careers", "evidence", "summary", "reviewedAt", "salt"], "credential");
  if (doc.schema !== CREDENTIAL_SCHEMA) fail("schema", `must be ${CREDENTIAL_SCHEMA}`);
  if (doc.schemaVersion !== CREDENTIAL_SCHEMA_VERSION) fail("schemaVersion", `unsupported version ${String(doc.schemaVersion)}`);
  if (doc.aggregation !== AGGREGATION_RULE) fail("aggregation", `unsupported rule ${String(doc.aggregation)}`);
  if (typeof doc.careers !== "object" || doc.careers === null) fail("careers", "must be an object");
  const keys = new Set(Object.keys(doc.careers));
  const expected = Array.from({ length: keys.size }, (_, i) => String(i + 1));
  if (!expected.every((k) => keys.has(k))) fail("careers", "keys must be 1..n");
  const careers = expected.map((k) => {
    const c = doc.careers[k];
    if (typeof c !== "object" || c === null) fail(`careers.${k}`, "must be an object");
    if (typeof c.verifiedMonths !== "string") fail(`careers.${k}.verifiedMonths`, "must be a string");
    return { ...c, verifiedMonths: c.verifiedMonths.split(",") };
  });
  return {
    chainId: doc.chainId,
    contract: doc.contract,
    owner: doc.owner,
    version: doc.version,
    subjectName: doc.subjectName,
    careers,
    evidence: doc.evidence,
    reviewedAt: doc.reviewedAt,
    salt: doc.salt,
  };
}

/**
 * Parses a credential file (UTF-8 canonical JSON) and checks that it is exactly the canonical form of a
 * valid v1 document whose summary matches the re-aggregated careers. Throws otherwise.
 */
export function parseCredentialJson(json: string, currentMonth?: string): CredentialDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return fail("credential", "is not valid JSON");
  }
  const rebuilt = buildCredential(toInput(parsed as CredentialDocument), currentMonth);
  if (canonicalCredentialJson(rebuilt) !== json) fail("credential", "is not in canonical form or its summary does not match the careers");
  return rebuilt;
}

/** Months per category -> the contract's uint80 (category c in bits 16*(c-1) .. 16*c-1). */
export function encodeMonths(m: readonly number[]): bigint {
  if (m.length !== 5) fail("months", "needs 5 categories");
  return m.reduce((acc, n, i) => {
    if (!Number.isInteger(n) || n < 0 || n > UINT16_MAX) fail(`months.${i + 1}`, "must be an integer 0-65535");
    return acc | (BigInt(n) << BigInt(16 * i));
  }, 0n);
}

/** The contract's uint80 -> months per category. */
export function decodeMonths(packed: bigint): Months {
  if (packed < 0n || packed >= 1n << 80n) fail("months", "must be a uint80");
  return WORK_CATEGORY_CODES.map((_, i) => Number((packed >> BigInt(16 * i)) & 0xffffn)) as Months;
}

/** Months of a document's summary, in category order. */
export const summaryMonths = (doc: CredentialDocument): Months => WORK_CATEGORY_CODES.map((c) => Number(doc.summary[String(c)])) as Months;
