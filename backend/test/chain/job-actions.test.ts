/**
 * The screens' action availability (shared/jobs/actions.ts) against the real JobEscrow on the isolated test node
 * (npm run test:chain, port 8546; time travel with evm_increaseTime is allowed ONLY here, never on the
 * development chain). For every state of the trade flow and every party, each action the module offers must
 * succeed and each action it does not offer must revert (tried one by one on an evm_snapshot).
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, type JsonRpcSigner, keccak256, toUtf8Bytes } from "ethers";
import { availableActions, type JobAction, type JobReads, type JobStatusName, type Outcome } from "../../../shared/jobs/actions.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8546") throw new Error("run with `npm run test:chain` (isolated node on port 8546)");
const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never[]; bytecode: string };
const STATUS: JobStatusName[] = ["NONE", "FUNDED", "OFFERED", "HIRED", "DISPUTED", "PAID", "CANCELLED", "REFUNDED"];
const OUTCOME: (Outcome | "NONE")[] = ["NONE", "PAY_WORKER", "REFUND_EMPLOYER"];
const HOUR = 3600;

describe("job actions offered by the screens = what the real JobEscrow accepts (isolated node, time travel)", () => {
  let provider: JsonRpcProvider;
  let escrow: Contract;
  let token: Contract;
  let employer: JsonRpcSigner;
  let worker: JsonRpcSigner;
  let outsider: JsonRpcSigner;
  const TERMS = keccak256(toUtf8Bytes("terms v1 (test)"));

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    const admin = await provider.getSigner(0);
    employer = await provider.getSigner(7);
    worker = await provider.getSigner(8);
    outsider = await provider.getSigner(9);
    const fwd = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
    const mock = await artifact("contracts/MockToken.sol/MockToken.json");
    const esc = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
    const f = await (await new ContractFactory(fwd.abi, fwd.bytecode, admin).deploy("SlotInTestForwarder")).waitForDeployment();
    const t = await (await new ContractFactory(mock.abi, mock.bytecode, admin).deploy(await f.getAddress())).waitForDeployment();
    const e = await (await new ContractFactory(esc.abi, esc.bytecode, admin).deploy(await t.getAddress(), await f.getAddress())).waitForDeployment();
    escrow = new Contract(await e.getAddress(), esc.abi, admin);
    token = new Contract(await t.getAddress(), mock.abi, admin);
    await (await escrow.getFunction("grantEmployer")(await employer.getAddress())).wait();
    await (await (token.connect(employer) as Contract).getFunction("faucet")()).wait();
    await (await (token.connect(employer) as Contract).getFunction("approve")(await escrow.getAddress(), 10n ** 30n)).wait();
  });
  after(() => provider?.destroy());

  const now = async () => BigInt((await provider.getBlock("latest"))!.timestamp);
  const travel = async (seconds: number) => {
    await provider.send("evm_increaseTime", [seconds]);
    await provider.send("evm_mine", []);
  };
  const as = (s: JsonRpcSigner) => escrow.connect(s) as Contract;

  async function reads(jobId: bigint): Promise<JobReads> {
    const j = await escrow.getFunction("getJob")(jobId);
    const s = await escrow.getFunction("pendingSettlement")(jobId);
    return {
      job: { status: STATUS[Number(j.status)], employer: j.employer, worker: j.worker, workStart: j.workStart, workEnd: j.workEnd, offerNonce: Number(j.offerNonce), cancelRequester: j.cancelRequester, cancelNonce: j.cancelNonce },
      now: await now(),
      deadline: await escrow.getFunction("paymentDeadline")(jobId),
      pendingCancellationRequester: await escrow.getFunction("pendingCancellationRequester")(jobId),
      pendingSettlement: { proposer: s[0], nonce: s[1], outcome: OUTCOME[Number(s[2])] },
    };
  }

  /** every action with the arguments a user would send (nonces from the same read) */
  function universe(r: JobReads): JobAction[] {
    const s = r.pendingSettlement;
    const pendingOutcome: Outcome = s.outcome === "NONE" ? "PAY_WORKER" : s.outcome;
    return [
      { name: "withdrawOffer", args: [r.job.offerNonce] },
      { name: "cancelJob", args: [] },
      { name: "expireJob", args: [] },
      { name: "acceptHire", args: [r.job.offerNonce] },
      { name: "rejectOffer", args: [r.job.offerNonce] },
      { name: "requestCancellation", args: [] },
      { name: "agreeCancellation", args: [r.job.cancelNonce] },
      { name: "rejectCancellation", args: [r.job.cancelNonce] },
      { name: "approveCompletion", args: [] },
      { name: "claimPayment", args: [] },
      { name: "raiseDispute", args: [] },
      { name: "proposeSettlement", args: ["PAY_WORKER"] },
      { name: "proposeSettlement", args: ["REFUND_EMPLOYER"] },
      { name: "agreeSettlement", args: [s.nonce, pendingOutcome] },
      { name: "rejectSettlement", args: [s.nonce] },
      { name: "withdrawSettlement", args: [s.nonce] },
    ];
  }
  const key = (a: JobAction) => `${a.name}(${a.args.map(String).join(",")})`;
  const encodeArgs = (jobId: bigint, a: JobAction): unknown[] => {
    const conv = (x: unknown) => (x === "PAY_WORKER" ? 1 : x === "REFUND_EMPLOYER" ? 2 : x);
    if (a.name === "acceptHire") return [jobId, a.args[0], TERMS];
    return [jobId, ...a.args.map(conv)];
  };

  /** For each party: offered actions succeed, the others revert (each on a fresh snapshot). */
  async function checkMatrix(jobId: bigint, label: string) {
    const r = await reads(jobId);
    for (const [who, signer] of [["employer", employer], ["worker", worker], ["outsider", outsider]] as const) {
      const me = await signer.getAddress();
      const offered = new Set(availableActions(r, me).map(key));
      for (const a of universe(r)) {
        const snap = await provider.send("evm_snapshot", []);
        let ok = true;
        try {
          await (await as(signer).getFunction(a.name)(...encodeArgs(jobId, a))).wait();
        } catch {
          ok = false;
        }
        await provider.send("evm_revert", [snap]);
        assert.equal(ok, offered.has(key(a)), `${label} / ${who} / ${key(a)}: contract ${ok ? "accepted" : "refused"}, screen ${offered.has(key(a)) ? "offers" : "hides"} it`);
      }
    }
    return r;
  }

  async function newJob(startIn = 2 * HOUR, length = 2 * HOUR) {
    const t = await now();
    const tx = await as(employer).getFunction("createJob")(10n ** 18n, t + BigInt(startIn), t + BigInt(startIn + length), 3, TERMS);
    const rc = await tx.wait();
    const ev = rc!.logs.map((l: { topics: string[]; data: string }) => escrow.interface.parseLog(l)).find((x: { name: string } | null) => x?.name === "JobCreated");
    return ev!.args.jobId as bigint;
  }
  const W = async () => worker.getAddress();

  it("before hiring: FUNDED, OFFERED (before start) and after start (expire only)", async () => {
    const id = await newJob();
    await checkMatrix(id, "FUNDED before start");
    await (await as(employer).getFunction("hireWorker")(id, await W())).wait();
    await checkMatrix(id, "OFFERED before start");
    await travel(3 * HOUR); // past workStart, still OFFERED
    await checkMatrix(id, "OFFERED after start");
  });

  it("hired: before start (mutual cancellation request / answer), during work, after end, after the 72h deadline", async () => {
    const id = await newJob();
    await (await as(employer).getFunction("hireWorker")(id, await W())).wait();
    await (await as(worker).getFunction("acceptHire")(id, 1, TERMS)).wait();
    await checkMatrix(id, "HIRED before start");
    await (await as(employer).getFunction("requestCancellation")(id)).wait();
    await checkMatrix(id, "HIRED, employer requested cancellation");
    const r = await reads(id);
    await (await as(worker).getFunction("rejectCancellation")(id, r.job.cancelNonce)).wait();
    await checkMatrix(id, "HIRED, cancellation rejected");
    await travel(2 * HOUR + 60); // working
    await checkMatrix(id, "HIRED during work");
    await travel(2 * HOUR); // after end, inside the 72h window
    await checkMatrix(id, "HIRED after end");
    await travel(72 * HOUR); // deadline passed
    const after = await checkMatrix(id, "HIRED after deadline");
    assert.ok(after.now >= after.deadline);
  });

  it("disputed: no proposal, proposal by the worker (employer answers / worker withdraws), final states offer nothing", async () => {
    const id = await newJob(HOUR, HOUR);
    await (await as(employer).getFunction("hireWorker")(id, await W())).wait();
    await (await as(worker).getFunction("acceptHire")(id, 1, TERMS)).wait();
    await travel(HOUR + 60);
    await (await as(employer).getFunction("raiseDispute")(id)).wait();
    await checkMatrix(id, "DISPUTED, no proposal");
    await (await as(worker).getFunction("proposeSettlement")(id, 1)).wait();
    const r = await checkMatrix(id, "DISPUTED, worker proposed PAY_WORKER");
    await (await as(employer).getFunction("agreeSettlement")(id, r.pendingSettlement.nonce, 1)).wait();
    assert.equal((await reads(id)).job.status, "PAID");
    await checkMatrix(id, "PAID (dispute settled)");
    // cancelled before hiring: nothing left to do
    const c = await newJob();
    await (await as(employer).getFunction("cancelJob")(c)).wait();
    await checkMatrix(c, "CANCELLED");
  });
});
