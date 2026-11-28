/**
 * Career extraction (admin review aid, 2026-11-29): grouping by workplace, the personal-data check before
 * the external classifier, the Gemini request / response contract (fake fetch, no network), the whole
 * pipeline on a synthetic test form, and the read-only admin API. All data is fictional.
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { Wallet } from "ethers";
import type { Db } from "../src/db/client.ts";
import { type Category, classificationRequest, CLASSIFY_INSTRUCTION, type ClassifyItem, geminiClassifier, parseClassification, type WorkplaceClassifier } from "../src/modules/credentials/extract/classifier.ts";
import { groupRecords } from "../src/modules/credentials/extract/group.ts";
import { extractCareerDraft } from "../src/modules/credentials/extract/index.ts";
import { sendDecision } from "../src/modules/credentials/extract/pii.ts";
import { parseStatement, STATEMENT_PARSERS, type StatementRecord } from "../src/modules/credentials/extract/statement.ts";
import { toLines, readPdfText } from "../src/modules/credentials/extract/pdf-text.ts";
import { emptyTestDb, type Json, startTestApi, type TestApi } from "./helpers.ts";
import { FakeCareerChain, testCareer } from "./career-helpers.ts";
import { tablePdf, testParser, testStatement } from "./extract-helpers.ts";
import { BN, makeUser, sendForm, type TestUser } from "./review-helpers.ts";

const NOW = Date.parse("2026-11-29T00:00:00Z");
const rec = (workplaceName: string | null, month: string | null, businessNumber: string | null = null, managementNumber: string | null = null): StatementRecord => ({
  workplaceName,
  month,
  businessNumber,
  managementNumber,
});
const warn = (w: { code: string; count: number }[], code: string) => w.find((x) => x.code === code)?.count ?? 0;

/** a classifier that records what it was given and answers from a table by name */
function fakeClassifier(byName: Record<string, Category | null>, outcome?: "QUOTA_EXCEEDED" | "FAILED") {
  const calls: ClassifyItem[][] = [];
  const c: WorkplaceClassifier = {
    model: "fake-model",
    async classify(items) {
      calls.push(items.map((i) => ({ ...i })));
      if (outcome) return { status: outcome };
      return { status: "OK", categories: new Map(items.map((i) => [i.ref, byName[i.name] ?? null])) };
    },
  };
  return { c, calls };
}

describe("career extraction: grouping by workplace", () => {
  it("groups rows per workplace, removes duplicate months, sorts; no category yet", () => {
    const { careers, warnings } = groupRecords(
      [rec("가상카페 강남점", "2025-04"), rec("가상 분식", "2025-03"), rec("가상카페  강남점 ", "2025-03"), rec("가상카페 강남점", "2025-04")],
      "2026-11",
    );
    assert.deepEqual(careers, [
      { workplaceName: "가상카페 강남점", businessNumber: null, workCategoryCode: null, verifiedMonths: ["2025-03", "2025-04"] },
      { workplaceName: "가상 분식", businessNumber: null, workCategoryCode: null, verifiedMonths: ["2025-03"] },
    ]);
    assert.deepEqual(warnings, []);
  });

  it("valid business numbers identify a workplace; invalid ones are dropped and never merge by number", () => {
    const { careers, warnings } = groupRecords(
      [rec("가상마트 1호점", "2025-01", BN.a), rec("가상마트 본점", "2025-02", BN.a), rec("가상마트 1호점", "2025-03", "123-11-12345")],
      "2026-11",
    );
    assert.equal(careers.length, 2);
    assert.deepEqual(careers[0], { workplaceName: "가상마트 1호점", businessNumber: "1234567891", workCategoryCode: null, verifiedMonths: ["2025-01", "2025-02"] });
    // the row with an invalid number is keyed by its name: not merged into the numbered workplace
    assert.deepEqual(careers[1], { workplaceName: "가상마트 1호점", businessNumber: null, workCategoryCode: null, verifiedMonths: ["2025-03"] });
    assert.equal(warn(warnings, "INVALID_BUSINESS_NUMBER"), 1);
    assert.equal(warn(warnings, "NAME_VARIANTS"), 1);
    assert.equal(warn(warnings, "AMBIGUOUS_WORKPLACE"), 1);
  });

  it("a management number is not a business number; it joins a numbered workplace only through an unambiguous link", () => {
    const { careers } = groupRecords(
      [rec("가상 물류", "2025-01", null, "12345678901"), rec("가상 물류", "2025-02", null, "12345678901"), rec("가상 편의점", "2025-01", BN.b, "55555555555"), rec("가상 편의점", "2025-02", null, "55555555555")],
      "2026-11",
    );
    assert.deepEqual(
      careers.map((c) => [c.workplaceName, c.businessNumber, c.verifiedMonths.join()]),
      [
        ["가상 물류", null, "2025-01,2025-02"], // keyed by the management number, never copied into businessNumber
        ["가상 편의점", "1111111119", "2025-01,2025-02"],
      ],
    );
    // the same management number with two different business numbers is ambiguous: rows without a number stay apart
    const amb = groupRecords([rec("가상 A", "2025-01", BN.a, "999"), rec("가상 A", "2025-02", BN.b, "999"), rec("가상 A", "2025-03", null, "999")], "2026-11");
    assert.equal(amb.careers.length, 3);
  });

  it("rows without a workplace name or month are not attached; future / malformed / old months are excluded", () => {
    const { careers, warnings } = groupRecords(
      [rec(null, "2025-01"), rec("가상 카페", null), rec("가상 카페", "2026-12"), rec("가상 카페", "2025-13"), rec("가상 카페", "1999-12"), rec("가상 카페", "2025-05")],
      "2026-11",
    );
    assert.deepEqual(careers.map((c) => c.verifiedMonths), [["2025-05"]]);
    assert.equal(warn(warnings, "UNASSIGNED_ROWS"), 2);
    assert.equal(warn(warnings, "MONTH_EXCLUDED"), 3);
  });
});

describe("career extraction: names that may leave the backend", () => {
  it("business-like names are sent; numbers, contacts, person-like names and the subject's name are kept back", () => {
    const ctx = { subjectName: "홍길동" };
    for (const ok of ["가상카페 강남점", "가상 분식 2호점", "(주)가상유통 물류센터", "스타벅스 가상점"]) assert.deepEqual(sendDecision(ok, ctx), { send: true }, ok);
    for (const bad of ["123-45-67891 가상상회", "가상카페 010-1234-5678", "880101-1234567", "a@b.kr 상회", "홍길동", "홍길동 상회", "가상상회 대표자 김", "성명 미상", "김철수"]) {
      assert.equal(sendDecision(bad, ctx).send, false, bad);
    }
    assert.deepEqual(sendDecision("가".repeat(61), ctx), { send: false, reason: "TOO_LONG" });
  });
});

describe("career extraction: Gemini request and response contract", () => {
  it("the request carries only the instruction and {ref, name}; extra fields cannot slip through", () => {
    const body = classificationRequest([{ ref: "w1", name: "가상카페", secret: "880101-1234567" } as unknown as ClassifyItem]);
    assert.deepEqual(Object.keys(body).sort(), ["contents", "generationConfig", "systemInstruction"]);
    assert.equal(body.systemInstruction.parts[0].text, CLASSIFY_INSTRUCTION);
    assert.deepEqual(JSON.parse(body.contents[0].parts[0].text), { workplaces: [{ ref: "w1", name: "가상카페" }] });
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.equal(body.generationConfig.temperature, 0);
    assert.doesNotMatch(JSON.stringify(body), /880101/);
  });

  it("answers are accepted only as exactly one valid category (1-5 or null) per ref", () => {
    const refs = ["w1", "w2"];
    const ok = parseClassification(JSON.stringify({ results: [{ ref: "w1", category: 2 }, { ref: "w2", category: null }] }), refs);
    assert.deepEqual([...ok!], [["w1", 2], ["w2", null]]);
    for (const bad of [
      "not json",
      JSON.stringify({ results: [{ ref: "w1", category: 2 }] }), // missing ref
      JSON.stringify({ results: [{ ref: "w1", category: 2 }, { ref: "w2", category: 2 }, { ref: "w3", category: 1 }] }), // unknown ref
      JSON.stringify({ results: [{ ref: "w1", category: 2 }, { ref: "w1", category: 1 }] }), // duplicate
      JSON.stringify({ results: [{ ref: "w1", category: 6 }, { ref: "w2", category: null }] }), // out of range
      JSON.stringify({ results: [{ ref: "w1", category: "1" }, { ref: "w2", category: null }] }), // string
      JSON.stringify({ results: [{ ref: "w1", category: 1, reason: "카페" }, { ref: "w2", category: null }] }), // extra text
    ]) {
      assert.equal(parseClassification(bad, refs), null, bad);
    }
  });

  it("HTTP call: key in a header (not the URL), model in the path; quota / errors / timeout / bad answers map to statuses", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const reply = (status: number, body: unknown) => async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init! });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    };
    const items = [{ ref: "w1", name: "가상카페" }];
    const good = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ results: [{ ref: "w1", category: 1 }] }) }] } }] };
    const key = `test-key-${"x".repeat(24)}`;
    const make = (f: typeof fetch) => geminiClassifier({ apiKey: key, model: "gemini-3.1-flash-lite", timeoutMs: 1000, fetch: f });

    const r = await make(reply(200, good) as typeof fetch).classify(items);
    assert.equal(r.status, "OK");
    assert.equal(r.status === "OK" && r.categories.get("w1"), 1);
    assert.equal(seen[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
    assert.equal((seen[0].init.headers as Record<string, string>)["x-goog-api-key"], key);
    assert.ok(!seen[0].url.includes(key));

    assert.equal((await make(reply(429, { error: "quota" }) as typeof fetch).classify(items)).status, "QUOTA_EXCEEDED");
    assert.equal((await make(reply(500, "oops") as typeof fetch).classify(items)).status, "FAILED");
    assert.equal((await make(reply(200, "<html>") as typeof fetch).classify(items)).status, "INVALID_RESPONSE");
    const cut = { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{" }] } }] };
    assert.equal((await make(reply(200, cut) as typeof fetch).classify(items)).status, "INVALID_RESPONSE");
    const timeout = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as typeof fetch;
    assert.equal((await make(timeout).classify(items)).status, "TIMEOUT");
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    assert.equal((await make(offline).classify(items)).status, "FAILED");
  });
});

describe("career extraction: pipeline on a synthetic test form", () => {
  const rows = [
    ["11111111111", "가상카페 강남점", BN.a, "2025-03"],
    ["11111111111", "가상카페 강남점", BN.a, "2025-04"],
    ["22222222222", "가상 분식", "", "2025-04"],
    ["33333333333", "홍길동", "", "2025-05"], // person-like name: never sent
    ["44444444444", "가상 무역", "123-11-12345", "2025-06"], // invalid business number: blank
  ];

  it("the registered parsers do not take the made-up test form: UNSUPPORTED_FORM", async () => {
    const lines = toLines(await readPdfText(await testStatement("홍길동", rows)));
    assert.throws(() => parseStatement(lines, STATEMENT_PARSERS), { code: "UNSUPPORTED_FORM" });
  });

  it("extracts name, workplaces, valid numbers and months; classifies only sendable names", async () => {
    const { c, calls } = fakeClassifier({ "가상카페 강남점": 1, "가상 분식": 2, "가상 무역": null });
    const d = await extractCareerDraft(await testStatement("홍길동", rows), { classifier: c, parsers: [testParser], now: () => NOW });
    assert.equal(d.form, "test-form");
    assert.equal(d.subjectName, "홍길동");
    assert.deepEqual(
      d.careers.map((x) => [x.workplaceName, x.businessNumber, x.workCategoryCode, x.verifiedMonths.join(), x.categorySource]),
      [
        ["가상카페 강남점", "123-45-67891", 1, "2025-03,2025-04", "LLM"],
        ["가상 분식", null, 2, "2025-04", "LLM"],
        ["홍길동", null, null, "2025-05", "NOT_SENT"],
        ["가상 무역", null, null, "2025-06", "UNDETERMINED"],
      ],
    );
    assert.deepEqual(d.classification, { status: "OK", model: "fake-model", sent: 3, notSent: 1 });
    assert.equal(warn(d.warnings, "INVALID_BUSINESS_NUMBER"), 1);
    // what left the backend: names and refs only
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      { ref: "w1", name: "가상카페 강남점" },
      { ref: "w2", name: "가상 분식" },
      { ref: "w3", name: "가상 무역" },
    ]);
    const sent = JSON.stringify(calls);
    for (const secret of ["홍길동", "1234567891", "123-45-67891", "11111111111", "2025-"]) assert.ok(!sent.includes(secret), secret);
  });

  it("no key, quota exhausted or failure: the careers are still returned with categories left for the admin", async () => {
    const pdf = await testStatement("홍길동", rows);
    const off = await extractCareerDraft(pdf, { classifier: null, parsers: [testParser], now: () => NOW });
    assert.equal(off.classification.status, "DISABLED");
    assert.equal(off.careers.length, 4);
    assert.ok(off.careers.every((x) => x.workCategoryCode === null));
    for (const outcome of ["QUOTA_EXCEEDED", "FAILED"] as const) {
      const d = await extractCareerDraft(pdf, { classifier: fakeClassifier({}, outcome).c, parsers: [testParser], now: () => NOW });
      assert.equal(d.classification.status, outcome);
      assert.deepEqual(d.careers.map((x) => x.categorySource), ["UNCLASSIFIED", "UNCLASSIFIED", "NOT_SENT", "UNCLASSIFIED"]);
      assert.equal(d.careers[0].verifiedMonths.join(), "2025-03,2025-04");
    }
  });
});

describe("career extraction API (read only)", () => {
  let db: Db;
  let api: TestApi;
  let admin: TestUser;
  let worker: TestUser;
  let logs: { m: string; d: unknown }[];
  let calls: ClassifyItem[][];

  async function setup(classifier?: WorkplaceClassifier | null) {
    await api?.close();
    if (db) await db.$disconnect();
    db = await emptyTestDb();
    const adminWallet = Wallet.createRandom().address;
    const fake = fakeClassifier({ "가상카페 강남점": 1 });
    calls = fake.calls;
    logs = [];
    const career = { ...testCareer(new FakeCareerChain(adminWallet)), extraction: { classifier: classifier === undefined ? fake.c : classifier, parsers: [testParser], adminLimit: 5 } };
    api = await startTestApi(db, { career, log: (m, d) => logs.push({ m, d }) });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: adminWallet });
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: true });
  }
  beforeEach(() => setup());
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });
  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);
  const apply = async (pdf: Uint8Array) => (await sendForm(api, "/career-applications", worker, {}, [{ field: "document", data: Buffer.from(pdf) }])).body.application.id as number;
  const statement = () => testStatement("홍길동", [["11111111111", "가상카페 강남점", BN.a, "2025-03"], ["22222222222", "홍길동", "", "2025-04"]]);
  /** every row of the tables the extraction must not touch */
  const snapshot = async () =>
    JSON.stringify(
      await Promise.all([db.careerApplication.findMany(), db.careerItem.findMany(), db.evidenceFile.findMany(), db.credentialIssuance.findMany(), db.user.findMany()]),
    );

  it("returns the draft without writing the database, files or logs; the application stays PENDING", async () => {
    const id = await apply(await statement());
    const before = await snapshot();
    const r = await req("POST", `/admin/career-applications/${id}/extract`, {}, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.body.draft.subjectName, "홍길동");
    assert.deepEqual(
      r.body.draft.careers.map((x: Json) => [x.workplaceName, x.businessNumber, x.workCategoryCode, x.categorySource]),
      [
        ["가상카페 강남점", "123-45-67891", 1, "LLM"],
        ["홍길동", null, null, "NOT_SENT"],
      ],
    );
    assert.equal(await snapshot(), before);
    assert.deepEqual(logs, []);
    assert.deepEqual(calls, [[{ ref: "w1", name: "가상카페 강남점" }]]);
    // the admin saves explicitly: the existing validation accepts the draft once a category is chosen
    const items = r.body.draft.careers.map((x: Json) => ({ workplaceName: x.workplaceName, ...(x.businessNumber ? { businessNumber: x.businessNumber } : {}), workCategoryCode: x.workCategoryCode ?? 5, verifiedMonths: x.verifiedMonths }));
    assert.equal((await req("PUT", `/admin/career-applications/${id}/items`, { subjectName: r.body.draft.subjectName, items }, admin)).status, 200);
  });

  it("admin only; PENDING only; unsupported form and unreadable PDF give codes without document text", async () => {
    const id = await apply(await statement());
    assert.equal((await req("POST", `/admin/career-applications/${id}/extract`, {}, worker)).status, 403);
    assert.equal((await api.request("POST", `/admin/career-applications/${id}/extract`, {})).status, 401);
    assert.equal((await req("POST", `/admin/career-applications/999/extract`, {}, admin)).status, 404);

    await req("POST", `/career-applications/${id}/cancel`, {}, worker);
    assert.equal((await req("POST", `/admin/career-applications/${id}/extract`, {}, admin)).body.error.code, "INVALID_STATE");

    const other = await apply(await tablePdf([[["다른 양식"], ["가상카페 강남점 2025-03"]]]));
    const u = await req("POST", `/admin/career-applications/${other}/extract`, {}, admin);
    assert.equal(u.status, 422);
    assert.equal(u.body.error.code, "UNSUPPORTED_FORM");
    assert.doesNotMatch(JSON.stringify(u.body), /가상카페/);
    assert.deepEqual(logs, []);
  });

  it("classification off: careers are returned with empty categories", async () => {
    await setup(null);
    const id = await apply(await statement());
    const r = await req("POST", `/admin/career-applications/${id}/extract`, {}, admin);
    assert.equal(r.body.draft.classification.status, "DISABLED");
    assert.ok(r.body.draft.careers.every((x: Json) => x.workCategoryCode === null));
  });

  it("rate limited per admin (the existing in-memory limiter)", async () => {
    const id = await apply(await statement());
    const rs = [];
    for (let i = 0; i < 6; i++) rs.push((await req("POST", `/admin/career-applications/${id}/extract`, {}, admin)).status);
    assert.deepEqual(rs, [200, 200, 200, 200, 200, 429]);
  });
});
