/**
 * Work category of workplaces from their names only, by the Gemini API (generateContent, structured
 * output), called with fetch. The request carries exactly: an instruction, and { ref, name } pairs where
 * `ref` is a per-request label (w1, w2, ...) — no document text, person, number, month, account or wallet.
 * The response is validated strictly; anything unexpected discards the whole answer (all null).
 * Nothing is logged or stored. Free tier: no automatic switch to a paid model on quota errors.
 */
import { z } from "zod";

export type Category = 1 | 2 | 3 | 4 | 5;
export interface ClassifyItem {
  ref: string;
  name: string;
}
export type ClassifyOutcome =
  | { status: "OK"; categories: Map<string, Category | null> }
  | { status: "QUOTA_EXCEEDED" | "FAILED" | "TIMEOUT" | "INVALID_RESPONSE" };

export interface WorkplaceClassifier {
  model: string;
  classify(items: readonly ClassifyItem[]): Promise<ClassifyOutcome>;
}

/** SlotIn work categories (shared/career WORK_CATEGORY_CODES 1..5, names as in the frontend). */
export const CATEGORY_NAMES: Record<Category, string> = { 1: "카페", 2: "음식점", 3: "편의점", 4: "일반 소매", 5: "기타" };

export const CLASSIFY_INSTRUCTION = [
  "You classify Korean workplaces into a work category using ONLY the workplace name.",
  "Categories: 1 = 카페 (cafe, coffee or dessert shop), 2 = 음식점 (restaurant, food service), 3 = 편의점 (convenience store),",
  "4 = 일반 소매 (other retail store), 5 = 기타 (the name clearly shows a business outside 1-4, e.g. a logistics centre or a factory).",
  "Return null when the name alone does not show the business type. Do not guess, and never use 5 for an unknown business.",
  "Answer for every ref exactly once, with the same ref strings.",
].join("\n");

/** Gemini structured-output schema (OpenAPI subset). */
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { ref: { type: "STRING" }, category: { type: "INTEGER", nullable: true } },
        required: ["ref", "category"],
      },
    },
  },
  required: ["results"],
} as const;

/** The request body (exported so tests can check that only allowed fields leave the backend). */
export function classificationRequest(items: readonly ClassifyItem[]) {
  const workplaces = items.map((i) => ({ ref: i.ref, name: i.name })); // rebuilt: no other field can slip through
  return {
    systemInstruction: { parts: [{ text: CLASSIFY_INSTRUCTION }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify({ workplaces }) }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA },
  };
}

const answer = z
  .object({
    results: z.array(z.object({ ref: z.string(), category: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.null()]) }).strict()),
  })
  .strict();

/** Categories by ref, or null if the answer is not exactly one valid entry for every ref sent. */
export function parseClassification(text: string, refs: readonly string[]): Map<string, Category | null> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const r = answer.safeParse(parsed);
  if (!r.success) return null;
  const out = new Map<string, Category | null>();
  for (const e of r.data.results) {
    if (!refs.includes(e.ref) || out.has(e.ref)) return null;
    out.set(e.ref, e.category);
  }
  return out.size === refs.length ? out : null;
}

export function geminiClassifier(opts: { apiKey: string; model: string; timeoutMs: number; fetch?: typeof fetch }): WorkplaceClassifier {
  const f = opts.fetch ?? fetch;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(opts.model)}:generateContent`;
  return {
    model: opts.model,
    async classify(items) {
      if (items.length === 0) return { status: "OK", categories: new Map() };
      let res: Response;
      try {
        res = await f(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
          body: JSON.stringify(classificationRequest(items)),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (e) {
        return { status: (e as { name?: string })?.name === "TimeoutError" ? "TIMEOUT" : "FAILED" };
      }
      if (res.status === 429) return { status: "QUOTA_EXCEEDED" };
      if (!res.ok) return { status: "FAILED" };
      let body: { candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[] };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        return { status: "INVALID_RESPONSE" };
      }
      const c = body.candidates?.[0];
      const text = c?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (c?.finishReason !== undefined && c.finishReason !== "STOP") return { status: "INVALID_RESPONSE" };
      const categories = parseClassification(text, items.map((i) => i.ref));
      return categories === null ? { status: "INVALID_RESPONSE" } : { status: "OK", categories };
    },
  };
}
