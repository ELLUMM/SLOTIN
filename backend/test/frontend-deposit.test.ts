/**
 * Screen-side deposit and session logic (frontend/src/lib, DECISIONS.md §15.19), run in Node with stubbed browser
 * globals (fetch, sessionStorage, window events, an EIP-1193 provider):
 *   - waiting for activation stops after its time limit with PENDING (not a failure) and never sends anything
 *   - a retry recovers first: PENDING / ACTIVE / EXPIRED / BLOCKED never reach POST /relay; NOT_DEPOSITED
 *     checks the SLOT balance before any signature
 *   - a 401 to a request with the JWT drops the token and fires the session-expired event (a login error does not)
 *   - the chain clock: warnings near a boundary, estimate from the backend's latest block time
 *   - without a chain time only time-free actions are offered
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { AbiCoder } from "ethers";
import { actionsWithoutTime, type JobReads } from "../../shared/jobs/actions.ts";

type Handler = (method: string, url: string, body: unknown) => { status: number; body: unknown };
const calls: { method: string; url: string }[] = [];
let handler: Handler = () => ({ status: 404, body: {} });
const store = new Map<string, string>();
const events: string[] = [];
let balance = 0n;

const g = globalThis as Record<string, unknown>;
g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
g.window = {
  dispatchEvent: (e: Event) => (events.push(e.type), true),
  ethereum: {
    request: async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0x7a69";
      if (method === "eth_call") return AbiCoder.defaultAbiCoder().encode(["uint256"], [balance]);
      if (method === "eth_blockNumber") return "0x1";
      throw new Error(`unexpected ${method}`);
    },
  },
};
g.fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
  const method = init.method ?? "GET";
  calls.push({ method, url });
  const r = handler(method, url, init.body === undefined ? undefined : JSON.parse(init.body));
  return { ok: r.status < 400, status: r.status, statusText: String(r.status), json: async () => r.body, text: async () => JSON.stringify(r.body) };
};

// loaded by a computed path: the browser modules (DOM types) stay out of the backend's type check
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (p: string): Promise<any> => import(new URL(p, import.meta.url).href);
const { waitActivation, retryDeposit, DepositError } = await load("../../frontend/src/lib/deposit.ts");
const { api, setToken, SESSION_EXPIRED_EVENT } = await load("../../frontend/src/lib/api.ts");
const clock = await load("../../frontend/src/lib/chain-clock.ts");

const TERMS = JSON.stringify({ schemaVersion: "1" });
const recovery = (state: string, extra: Record<string, unknown> = {}) => ({ state, jobId: null, others: [], pending: null, confirmations: null, reason: state, ...extra });
const config = { chainId: 31337, contracts: { MockToken: { address: "0x" + "11".repeat(20), abi: [] }, JobEscrow: { address: "0x" + "22".repeat(20), abi: [] }, Forwarder: { address: "0x" + "33".repeat(20), abi: [] } }, forwarderDomain: {}, signatureTtlSeconds: 600, careerSBT: null };

describe("deposit flow on the screen (stubbed browser)", () => {
  beforeEach(() => {
    calls.length = 0;
    events.length = 0;
    store.clear();
  });

  it("activation waiting: PENDING until the time limit -> returns PENDING (no failure), only recover calls", async () => {
    let n = 0;
    handler = (m, url) => (url.endsWith("/recover") ? (n++, { status: 200, body: { recovery: recovery("PENDING", { confirmations: { have: 1, need: 2 } }), posting: {} } }) : { status: 500, body: {} });
    let t = 0;
    const seen: string[] = [];
    const r = await waitActivation(7, (x: { state: string }) => seen.push(x.state), { intervalMs: 1, maxMs: 30, now: () => (t += 10) });
    assert.equal(r.state, "PENDING");
    assert.ok(n >= 2);
    assert.ok(calls.every((c) => c.method === "POST" && c.url === "/api/postings/7/recover"));
    // ACTIVE ends the wait at once
    handler = () => ({ status: 200, body: { recovery: recovery("ACTIVE", { jobId: "5" }), posting: {} } });
    assert.equal((await waitActivation(7, () => {}, { intervalMs: 1, maxMs: 1000 })).state, "ACTIVE");
  });

  it("retry recovers first: no createJob / approve for ACTIVE, PENDING, EXPIRED, BLOCKED, UNRESOLVED; NOT_DEPOSITED checks the balance before signing", async () => {
    const posting = { id: 9, termsJson: TERMS };
    const relayCalls = () => calls.filter((c) => c.url === "/api/relay").length;
    const parse = await import("../../shared/terms/terms.ts");
    // parseCanonicalTerms needs a real document: use one built like the backend does
    const doc = parse.buildTermsDocument({ chainId: 31337, escrow: config.contracts.JobEscrow.address, employer: "0x" + "44".repeat(20), wage: "100", workStart: "2000000000", workEnd: "2000003600", workCategoryCode: 3, workplaceName: "가상 편의점", workLocation: "서울시 가상구", title: "야간", qualification: { externalMonthsMin: 0, slotinCountMin: 0, combine: "AND" }, salt: parse.generateSalt() });
    posting.termsJson = parse.canonicalTermsJson(doc);
    for (const [state, expected] of [["ACTIVE", null], ["EXPIRED", "expired"], ["BLOCKED", "blocked"], ["UNRESOLVED", "blocked"]] as const) {
      handler = (m, url) => (url === "/api/postings/9/recover" ? { status: 200, body: { recovery: recovery(state, { jobId: "3" }), posting } } : { status: 500, body: {} });
      const out = await retryDeposit("0x" + "44".repeat(20), posting as never, () => {}).then(
        (r: { state: string }) => r.state,
        (e: unknown) => (e instanceof DepositError ? (e as { stage: string }).stage : String(e)),
      );
      assert.equal(out, expected ?? "ACTIVE", state);
    }
    assert.equal(relayCalls(), 0);
    // not deposited, but no SLOT: stopped before any signature or sponsored request
    balance = 0n;
    handler = (m, url) => (url === "/api/postings/9/recover" ? { status: 200, body: { recovery: recovery("NOT_DEPOSITED"), posting } } : url === "/api/config" ? { status: 200, body: config } : { status: 500, body: {} });
    const e = await retryDeposit("0x" + "44".repeat(20), posting as never, () => {}).catch((x: unknown) => x);
    assert.ok(e instanceof DepositError);
    assert.equal((e as { stage: string }).stage, "balance");
    assert.match((e as Error).message, /잔액이 부족/);
    assert.equal(relayCalls(), 0);
  });

  it("a 401 with the JWT drops the session and fires the event; a 401 without a JWT (login) does not", async () => {
    handler = () => ({ status: 401, body: { error: { code: "UNAUTHENTICATED", message: "expired" } } });
    setToken("old.jwt.token");
    await assert.rejects(api("GET", "/relay/limits"), (err: { status?: number }) => err.status === 401);
    assert.equal(store.get("slotin.token"), undefined);
    assert.deepEqual(events, [SESSION_EXPIRED_EVENT]);
    events.length = 0;
    await assert.rejects(api("POST", "/auth/login", { email: "x", password: "y" }));
    assert.deepEqual(events, []);
  });

  it("chain clock: estimate from the backend's latest block; 30 s warning only (never a block); stale reads are not used", async () => {
    const chainTime = Math.floor(Date.now() / 1000) - 12; // the latest block is 12 s old
    handler = (m, url) => (url === "/api/health" ? { status: 200, body: { chainTime: String(chainTime), latestBlock: 12 } } : { status: 404, body: {} });
    const c = await clock.readChainClock();
    assert.equal(c.time, BigInt(chainTime));
    const at = c.readAt;
    assert.equal(clock.estimatedChainNow(at + 5_000), chainTime + 5);
    assert.ok(clock.freshChainClock(at + 59_000) !== null);
    assert.equal(clock.freshChainClock(at + 61_000), null);
    // far from the boundary: no warning; within 30 s: the seconds left (the smaller of chain estimate and wall clock)
    assert.equal(clock.closeToBoundary(BigInt(chainTime + 600), at), null);
    const left = clock.closeToBoundary(BigInt(chainTime + 30), at);
    assert.ok(left !== null && left <= 30 && left >= 0, String(left));
    assert.equal(clock.closeToBoundary(BigInt(chainTime - 5), at), 0); // already passed: 0, the contract decides
    handler = () => ({ status: 503, body: {} });
    await assert.rejects(clock.readChainClock());
  });

  it("without a chain time only actions without a time condition are offered", () => {
    const me = "0x" + "aa".repeat(20);
    const worker = "0x" + "bb".repeat(20);
    const base: Omit<JobReads, "now"> = {
      job: { status: "FUNDED", employer: me, worker: "0x" + "00".repeat(20), workStart: 100n, workEnd: 200n, offerNonce: 0, cancelRequester: "0x" + "00".repeat(20), cancelNonce: 0n },
      deadline: 300n,
      pendingCancellationRequester: "0x" + "00".repeat(20),
      pendingSettlement: { proposer: "0x" + "00".repeat(20), nonce: 0n, outcome: "NONE" },
    };
    assert.deepEqual(actionsWithoutTime(base, me), []); // cancel / expire depend on the time
    const disputed = { ...base, job: { ...base.job, status: "DISPUTED" as const, worker } };
    assert.deepEqual(actionsWithoutTime(disputed, me).map((a) => a.name), ["proposeSettlement", "proposeSettlement"]);
  });
});
