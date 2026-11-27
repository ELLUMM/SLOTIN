/**
 * Trade history aggregation (shared/history/aggregate.ts, IMPLEMENTATION_PLAN B1–B3) on synthetic events:
 * career recognition (NORMAL / TIMEOUT / DISPUTE_PAID, one per job id, SlotIn postings only, integrity gate,
 * on-chain category and times, contracted hours only after workEnd), bidirectional statistics, offer /
 * cancellation / settlement linking and block range chunking.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Wallet } from "ethers";
import { blockRanges, cancellationRounds, employerExtra, jobFacts, offerRounds, partyStats, type PostingCheck, settlementRounds, workerCareer } from "../../shared/history/aggregate.ts";
import { type EscrowEvent, type EscrowEventName, toEscrowEvent } from "../../shared/history/events.ts";

const E1 = Wallet.createRandom().address;
const E2 = Wallet.createRandom().address;
const W1 = Wallet.createRandom().address;
const W2 = Wallet.createRandom().address;
const HASH = (n: number) => "0x" + n.toString(16).padStart(64, "0");
let block = 0;
const ev = (name: EscrowEventName, jobId: number, args: Record<string, unknown>, b = ++block): EscrowEvent =>
  toEscrowEvent(name, { jobId: BigInt(jobId), ...args }, { blockNumber: b, logIndex: 0, txHash: HASH(b) });
const created = (jobId: number, employer: string, cat: number, start: number, end: number) => ev("JobCreated", jobId, { employer, workCategoryCode: cat, wage: 100n, workStart: BigInt(start), workEnd: BigInt(end), termsHash: HASH(1000 + jobId) });
const hired = (jobId: number, employer: string, worker: string, nonce = 1, termsHash = HASH(1000 + jobId)) => ev("WorkerHired", jobId, { employer, worker, nonce, termsHash });
const finalized = (jobId: number, employer: string, worker: string, completionType: number, actor: string, status = 5) => ev("JobFinalized", jobId, { employer, worker, status, completionType, recipient: worker, amount: 100n, actor });
const dispute = (jobId: number, employer: string, worker: string) => ev("DisputeRaised", jobId, { employer, worker });
const check = (jobId: number, ok = true, problems: string[] = []): [string, PostingCheck] => [String(jobId), { postingId: jobId, title: `공고 ${jobId}`, workplaceName: "가상 편의점", ok, problems }];
// CompletionType enum positions
const NORMAL = 1, TIMEOUT = 2, DISPUTE_PAID = 3, DISPUTE_REFUNDED = 4, CANCELLED_BY_EMPLOYER = 5, EXPIRED = 6, CANCELLED_MUTUAL = 7;

describe("internal SlotIn career (workerCareer)", () => {
  const NOW = 10_000;
  const events = [
    // 1 NORMAL (cat 3, ended), 2 TIMEOUT (cat 1, other employer), 3 DISPUTE_PAID before workEnd (cat 3)
    created(1, E1, 3, 1000, 4600), hired(1, E1, W1), finalized(1, E1, W1, NORMAL, E1),
    created(2, E2, 1, 2000, 9200), hired(2, E2, W1), finalized(2, E2, W1, TIMEOUT, W1),
    created(3, E1, 3, 5000, 50_000), hired(3, E1, W1), dispute(3, E1, W1), finalized(3, E1, W1, DISPUTE_PAID, W1),
    // not recognized: refund, mutual cancel, open dispute, in progress
    created(4, E1, 3, 1000, 2000), hired(4, E1, W1), dispute(4, E1, W1), finalized(4, E1, W1, DISPUTE_REFUNDED, W1, 7),
    created(5, E1, 3, 20_000, 30_000), hired(5, E1, W1), finalized(5, E1, W1, CANCELLED_MUTUAL, E1, 6),
    created(6, E1, 3, 1000, 2000), hired(6, E1, W1), dispute(6, E1, W1),
    created(7, E1, 3, 20_000, 30_000), hired(7, E1, W1),
    // not a SlotIn job (no posting) and a tampered posting (integrity failed)
    created(8, E1, 2, 1000, 2000), hired(8, E1, W1), finalized(8, E1, W1, NORMAL, E1),
    created(9, E1, 2, 1000, 2000), hired(9, E1, W1), finalized(9, E1, W1, NORMAL, E1),
    // accepted another hash than the one created (cannot happen on-chain; must not be counted)
    created(10, E1, 2, 1000, 2000), hired(10, E1, W1, 1, HASH(1)), finalized(10, E1, W1, NORMAL, E1),
    // another worker's job
    created(11, E1, 4, 1000, 2000), hired(11, E1, W2), finalized(11, E1, W2, NORMAL, E1),
  ];
  const postings = new Map([check(1), check(2), check(3), check(4), check(5), check(6), check(7), check(9, false, ["termsHash", "workCategoryCode"]), check(10), check(11)]);

  it("counts NORMAL / TIMEOUT / DISPUTE_PAID once per job, on-chain category, hours only after workEnd", () => {
    // the same events read twice (overlapping ranges) do not double count
    const c = workerCareer(W1, jobFacts([...events, ...events]).values(), postings, BigInt(NOW));
    assert.equal(c.recognizedTotal, 3);
    assert.deepEqual(c.byCategory, [
      { workCategoryCode: 1, count: 1, latestWorkEnd: "9200", contractedSeconds: "7200" },
      { workCategoryCode: 3, count: 2, latestWorkEnd: "4600", contractedSeconds: "3600" },
    ]);
    assert.equal(c.contractedSeconds, "10800"); // job 3 (workEnd 50000 > now) not yet
    assert.equal(c.latestWorkEnd, "9200");
    assert.equal(c.awaitingWorkEnd, 1);
    assert.equal(c.distinctEmployers, 2);
    assert.deepEqual(c.recent.map((j) => j.jobId), ["3", "2", "1"]);
    assert.deepEqual(c.unverified.map((u) => [u.jobId, u.problems]), [["10", ["hiredTermsHash"]], ["9", ["termsHash", "workCategoryCode"]]]);
    // once workEnd of job 3 has passed it joins the hours and the latest date
    const later = workerCareer(W1, jobFacts(events).values(), postings, 60_000n);
    assert.equal(later.contractedSeconds, String(10800 + 45000));
    assert.equal(later.latestWorkEnd, "50000");
    assert.equal(later.awaitingWorkEnd, 0);
    // recent list limit
    assert.equal(workerCareer(W1, jobFacts(events).values(), postings, BigInt(NOW), 2).recent.length, 2);
  });

  it("the database cannot change the category: the on-chain JobCreated value is used", () => {
    const c = workerCareer(W1, jobFacts(events).values(), postings, BigInt(NOW));
    assert.ok(c.recent.every((j) => j.workCategoryCode === (j.jobId === "2" ? 1 : 3)));
  });

  it("bidirectional statistics (§9-7), the same definitions for both sides", () => {
    const slotin = [...jobFacts(events).values()].filter((f) => postings.has(f.jobId));
    assert.deepEqual(partyStats(slotin, "worker", W1), { hired: 9, paidNormal: 3, paidTimeout: 1, disputeRaised: 3, disputePaid: 1, disputeRefunded: 1, disputeOpen: 1, cancelledMutual: 1, inProgress: 1 });
    assert.deepEqual(partyStats(slotin, "employer", E1), { hired: 9, paidNormal: 4, paidTimeout: 0, disputeRaised: 3, disputePaid: 1, disputeRefunded: 1, disputeOpen: 1, cancelledMutual: 1, inProgress: 1 });
    assert.deepEqual(partyStats(slotin, "employer", E2).paidTimeout, 1);
    const pre = jobFacts([created(20, E2, 1, 1, 2), finalized(20, E2, "0x0000000000000000000000000000000000000000", CANCELLED_BY_EMPLOYER, E2, 6), created(21, E2, 1, 1, 2), finalized(21, E2, "0x0000000000000000000000000000000000000000", EXPIRED, W2, 6), created(22, E2, 1, 1, 2)]);
    assert.deepEqual(employerExtra(pre.values(), E2), { created: 3, cancelledBeforeHire: 1, expired: 1, recruiting: 1 });
    assert.equal(partyStats(pre.values(), "employer", E2).hired, 0); // pre-hire jobs are outside confirmed trades
  });
});

describe("one job's linked records", () => {
  it("offers by nonce: withdrawn, rejected, hired; an open offer closes with the job", () => {
    const evs = [
      ev("WorkerOffered", 1, { employer: E1, worker: W1, nonce: 1 }),
      ev("OfferWithdrawn", 1, { employer: E1, worker: W1, nonce: 1 }),
      ev("WorkerOffered", 1, { employer: E1, worker: W2, nonce: 2 }),
      ev("OfferRejected", 1, { employer: E1, worker: W2, nonce: 2 }),
      ev("WorkerOffered", 1, { employer: E1, worker: W1, nonce: 3 }),
      hired(1, E1, W1, 3, HASH(7)),
    ];
    assert.deepEqual(offerRounds(evs).map((r) => [r.nonce, r.outcome, r.closedBy?.actor, r.termsHash]), [
      [1, "WITHDRAWN", E1, null],
      [2, "REJECTED", W2, null],
      [3, "HIRED", W1, HASH(7)],
    ]);
    const open = offerRounds([ev("WorkerOffered", 2, { employer: E1, worker: W1, nonce: 1 }), finalized(2, E1, W1, CANCELLED_BY_EMPLOYER, E1, 6)]);
    assert.equal(open[0]!.outcome, "CLOSED");
  });

  it("cancellation requests: rejected, agreed (the last open request), unanswered, pending", () => {
    const evs = [
      ev("CancellationRequested", 1, { requester: W1, nonce: 1 }),
      ev("CancellationRejected", 1, { requester: W1, rejecter: E1, nonce: 1 }),
      ev("CancellationRequested", 1, { requester: E1, nonce: 2 }),
      finalized(1, E1, W1, CANCELLED_MUTUAL, W1, 6),
    ];
    assert.deepEqual(cancellationRounds(evs, false).map((r) => [r.nonce, r.outcome, r.closedBy?.actor]), [["1", "REJECTED", E1], ["2", "AGREED", W1]]);
    const lapsed = [ev("CancellationRequested", 2, { requester: W1, nonce: 1 })];
    assert.equal(cancellationRounds(lapsed, false)[0]!.outcome, "UNANSWERED");
    assert.equal(cancellationRounds(lapsed, true)[0]!.outcome, "PENDING");
  });

  it("settlements: rejected, withdrawn, agreed = the last proposal before JobFinalized, agreed by its actor", () => {
    const evs = [
      ev("SettlementProposed", 1, { proposer: E1, nonce: 1, outcome: 2 }),
      ev("SettlementRejected", 1, { proposer: E1, rejecter: W1, nonce: 1 }),
      ev("SettlementProposed", 1, { proposer: E1, nonce: 2, outcome: 2 }),
      ev("SettlementWithdrawn", 1, { proposer: E1, nonce: 2 }),
      ev("SettlementProposed", 1, { proposer: W1, nonce: 3, outcome: 2 }),
      finalized(1, E1, W1, DISPUTE_REFUNDED, E1, 7),
    ];
    assert.deepEqual(settlementRounds(evs).map((r) => [r.nonce, r.outcome, r.result, r.closedBy?.actor]), [
      ["1", "REFUND_EMPLOYER", "REJECTED", W1],
      ["2", "REFUND_EMPLOYER", "WITHDRAWN", E1],
      ["3", "REFUND_EMPLOYER", "AGREED", E1],
    ]);
    assert.equal(settlementRounds([ev("SettlementProposed", 3, { proposer: E1, nonce: 1, outcome: 1 })])[0]!.result, "PENDING");
  });
});

describe("block ranges for eth_getLogs", () => {
  it("cover [from, to] exactly once, at most `size` blocks each; 0 = one range", () => {
    for (const [from, to, size] of [[0, 0, 1], [5, 104, 10], [5, 105, 10], [102, 5000, 2000], [7, 6, 3], [0, 999, 0]] as const) {
      const r = blockRanges(from, to, size);
      const covered = r.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i));
      assert.deepEqual(covered, to < from ? [] : Array.from({ length: to - from + 1 }, (_, i) => from + i));
      if (size > 0) assert.ok(r.every(([a, b]) => b - a + 1 <= size));
      else assert.equal(r.length, to < from ? 0 : 1);
    }
  });
});
