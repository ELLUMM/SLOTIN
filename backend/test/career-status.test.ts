/**
 * Worker career screen mapping (frontend/src/lib/career-status.ts, 2026-11-29): the current SBT's validity
 * and the progress of the current application are independent. Regressions: revoked months shown as valid,
 * progress stuck on "발급 동의" after a revocation, an update application inheriting the previous cycle's
 * consent / issuance.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyLabel,
  careerProgress,
  credentialMonthsText,
  currentCycle,
  type ProgressInput,
  validMonths,
} from "../../frontend/src/lib/career-status.ts";

const date = (iso: string) => iso.slice(0, 10);
const app = (id: number, status: string) => ({ id, status, createdAt: `2026-11-${String(10 + id).padStart(2, "0")}T00:00:00Z` });
const iss = (id: number, applicationId: number, state: string) => ({ id, applicationId, state });
const run = (over: Partial<ProgressInput>) => careerProgress({ key: "OK", applications: [], issuances: [], sbt: { status: "NONE", version: 0 }, date, ...over });
const states = (over: Partial<ProgressInput>) => run(over).map((s) => s.state);
const texts = (over: Partial<ProgressInput>) => run(over).map((s) => s.text);

describe("career status mapping (worker career screen)", () => {
  it("valid months: only an ACTIVE credential; REVOKED, NONE and UNAVAILABLE have none", () => {
    const months = [1, 0, 2, 0, 0];
    assert.deepEqual(validMonths({ state: "ACTIVE", tokenId: "1", version: 1, months }), months);
    assert.equal(validMonths({ state: "REVOKED", tokenId: "1", version: 2, months }), null);
    assert.equal(validMonths({ state: "NONE" }), null);
    assert.equal(validMonths({ state: "UNAVAILABLE" }), null);
    assert.equal(validMonths(null), null);
  });

  it("apply button: 경력 신청 / 경력 갱신 신청 / 경력증명 재신청", () => {
    assert.equal(applyLabel("NONE"), "경력 신청");
    assert.equal(applyLabel(undefined), "경력 신청");
    assert.equal(applyLabel("ACTIVE"), "경력 갱신 신청");
    assert.equal(applyLabel("REVOKED"), "경력증명 재신청");
  });

  it("applicant months for the employer: a revoked credential shows 철회됨, not its old months", () => {
    assert.equal(credentialMonthsText({ base: { credential: "REVOKED" }, external: { value: 7 } }), "철회됨");
    assert.equal(credentialMonthsText({ base: { credential: "NONE" }, external: { value: 0 } }), "없음");
    assert.equal(credentialMonthsText({ base: { credential: "ACTIVE" }, external: { value: 7 } }), "7개월");
    assert.equal(credentialMonthsText({ base: { credential: null }, external: { value: null } }), "?개월");
  });

  it("first application: nothing yet -> pending review -> consent needed -> issued", () => {
    assert.deepEqual(states({}), ["done", "now", "wait", "wait", "wait"]);
    assert.deepEqual(states({ applications: [app(1, "PENDING")] }), ["done", "done", "now", "wait", "wait"]);
    assert.deepEqual(texts({ applications: [app(1, "APPROVED")] })[3], "발급 준비 대기");
    assert.deepEqual(states({ applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "PREPARED")] }), ["done", "done", "done", "now", "wait"]);
    assert.deepEqual(states({ applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "SUBMITTED")] }), ["done", "done", "done", "done", "now"]);
    const done = { applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 1 } };
    assert.deepEqual(states(done), ["done", "done", "done", "done", "done"]);
    assert.equal(texts(done)[4], "유효 · 버전 1");
  });

  it("problem 2: revoked after the cycle, no new application -> back to 경력 신청, key stays done", () => {
    const input = { applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "CONFIRMED")], sbt: { status: "REVOKED" as const, version: 2 } };
    assert.equal(currentCycle(input), null);
    assert.deepEqual(states(input), ["done", "now", "wait", "wait", "wait"]);
    assert.deepEqual(texts(input), ["완료", "재신청 필요", "대기", "대기", "철회됨 · 버전 2"]);
  });

  it("problem 3: an update application while ACTIVE does not inherit the previous consent / issuance", () => {
    const base = { applications: [app(1, "APPROVED"), app(2, "PENDING")], issuances: [iss(1, 1, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 1 } };
    // before the fix: review grey, consent and issued blue
    assert.deepEqual(states(base), ["done", "done", "now", "wait", "wait"]);
    assert.deepEqual(texts(base).slice(2), ["심사 대기", "대기", "대기"]);
    // approved and prepared: consent is the current step; the new version is not issued yet
    const prepared = { ...base, applications: [app(1, "APPROVED"), app(2, "APPROVED")], issuances: [iss(1, 1, "CONFIRMED"), iss(2, 2, "PREPARED")] };
    assert.deepEqual(states(prepared), ["done", "done", "done", "now", "wait"]);
    // confirmed: SBT version 2 ACTIVE
    const updated = { ...prepared, issuances: [iss(1, 1, "CONFIRMED"), iss(2, 2, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 2 } };
    assert.deepEqual(states(updated), ["done", "done", "done", "done", "done"]);
    assert.equal(texts(updated)[4], "유효 · 버전 2");
  });

  it("re-application after a revocation: the new cycle's steps only; issued stays waiting until the new SBT", () => {
    const revoked = { status: "REVOKED" as const, version: 2 };
    const pending = { applications: [app(1, "APPROVED"), app(2, "PENDING")], issuances: [iss(1, 1, "CONFIRMED")], sbt: revoked };
    assert.deepEqual(states(pending), ["done", "done", "now", "wait", "wait"]);
    const prepared = { applications: [app(1, "APPROVED"), app(2, "APPROVED")], issuances: [iss(1, 1, "CONFIRMED"), iss(2, 2, "PREPARED")], sbt: revoked };
    assert.deepEqual(states(prepared), ["done", "done", "done", "now", "wait"]);
    const consented = { ...prepared, issuances: [iss(1, 1, "CONFIRMED"), iss(2, 2, "CONSENTED")] };
    assert.deepEqual(states(consented), ["done", "done", "done", "done", "wait"]);
    const reissued = { ...prepared, issuances: [iss(1, 1, "CONFIRMED"), iss(2, 2, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 3 } };
    assert.deepEqual(states(reissued), ["done", "done", "done", "done", "done"]);
  });

  it("expired / stale issuance of the current application: consent not done; rejection and cancellation", () => {
    const expired = { applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "EXPIRED")] };
    assert.deepEqual(states(expired), ["done", "done", "done", "wait", "wait"]);
    assert.match(texts(expired)[3], /만료/);
    // re-prepared after expiry: the latest issuance of the application counts
    assert.deepEqual(states({ ...expired, issuances: [iss(1, 1, "EXPIRED"), iss(2, 1, "PREPARED")] })[3], "now");
    const rejected = { applications: [app(1, "REJECTED")] };
    assert.deepEqual(states(rejected), ["done", "done", "now", "wait", "wait"]);
    assert.equal(texts(rejected)[2], "반려");
    // a cancelled latest application is ignored (the previous finished cycle stays)
    const cancelled = { applications: [app(1, "APPROVED"), app(2, "CANCELLED")], issuances: [iss(1, 1, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 1 } };
    assert.deepEqual(states(cancelled), ["done", "done", "done", "done", "done"]);
  });

  it("a key missing in this browser does not undo a finished application", () => {
    const input = { key: "MISSING" as const, applications: [app(1, "APPROVED")], issuances: [iss(1, 1, "CONFIRMED")], sbt: { status: "ACTIVE" as const, version: 1 } };
    assert.deepEqual(states(input), ["now", "done", "done", "done", "done"]);
    assert.equal(texts(input)[0], "이 브라우저에 키 없음");
    assert.deepEqual(states({ key: "NONE" }), ["now", "wait", "wait", "wait", "wait"]);
  });

  it("ordering invariant: across all combinations, application steps are done only as a prefix", () => {
    const appStates = ["PENDING", "APPROVED", "REJECTED", "CANCELLED"];
    const issStates = [null, "PREPARED", "CONSENTED", "SUBMITTED", "CONFIRMED", "STALE", "EXPIRED"];
    const sbts = [null, { status: "NONE" as const, version: 0 }, { status: "ACTIVE" as const, version: 1 }, { status: "REVOKED" as const, version: 2 }];
    for (const a1 of appStates)
      for (const a2 of [null, ...appStates])
        for (const i1 of issStates)
          for (const i2 of issStates)
            for (const sbt of sbts)
              for (const key of ["OK", "MISSING"] as const) {
                const applications = [app(1, a1), ...(a2 ? [app(2, a2)] : [])];
                const issuances = [...(i1 ? [iss(1, 1, i1)] : []), ...(i2 && a2 ? [iss(2, 2, i2)] : [])];
                const flow = careerProgress({ key, applications, issuances, sbt, date }).slice(1).map((s) => s.state);
                const firstNotDone = flow.findIndex((s) => s !== "done");
                if (firstNotDone >= 0) assert.ok(flow.slice(firstNotDone).every((s) => s !== "done"), JSON.stringify({ applications, issuances, sbt, flow }));
                // the issued step is done only with an ACTIVE credential
                if (flow[3] === "done") assert.equal(sbt?.status, "ACTIVE");
                // at most one current step in the application flow
                assert.ok(flow.filter((s) => s === "now").length <= 1, JSON.stringify(flow));
              }
  });
});
