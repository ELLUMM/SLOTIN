/**
 * Exercises the deployed contracts over the local node's JSON-RPC (not the in-process test network):
 * normal approval, 72h timeout claim (via evm_setNextBlockTimestamp), dispute + settlement, mutual
 * cancellation, offer versioning (stale responses after a re-offer), work category / terms hash
 * recording and checking, and the actor recorded in JobFinalized.
 * Terms hashes here are stand-ins (keccak of a label); the canonical terms hashing module is
 * planned for the backend/frontend stages. Uses the addresses from deployments/localhost.json. LOCAL ONLY: it moves chain time.
 *
 * Usage: npm run node            (separate terminal)
 *        npm run deploy:local
 *        npm run smoke:local
 */
import { network } from "hardhat";
import { assertExpectedChain, readDeployment, verifyDeployment } from "./lib/deployment.js";

const connection = await network.create();
const { ethers, networkName } = connection;
const { chainId } = await ethers.provider.getNetwork();
assertExpectedChain(networkName, chainId);
if (chainId !== 31337n) throw new Error("smoke-local moves chain time and must only run on the local node");

const record = await readDeployment(networkName);
if (!(await verifyDeployment(ethers.provider, record)).every((r) => r.ok)) {
  throw new Error("deployments/localhost.json does not match the chain; run npm run deploy:local first");
}

const [admin, employer, worker] = await ethers.getSigners();
const escrow = await ethers.getContractAt("JobEscrow", record.contracts.JobEscrow.address);
const token = await ethers.getContractAt("MockToken", record.contracts.MockToken.address);
const escrowAddress = record.contracts.JobEscrow.address;

const HOUR = 3600n;
const WAGE = ethers.parseUnits("50", 18);
const CAFE = 1;
const RESTAURANT = 2;
const MAX_CATEGORY = 5; // 1 cafe, 2 restaurant, 3 convenience store, 4 general retail, 5 other
const termsHashFor = (label: string) => ethers.id(`slotin smoke terms: ${label}`);
const STATUS = ["NONE", "FUNDED", "OFFERED", "HIRED", "DISPUTED", "PAID", "CANCELLED", "REFUNDED"];
const COMPLETION = ["NONE", "NORMAL", "TIMEOUT", "DISPUTE_PAID", "DISPUTE_REFUNDED", "CANCELLED_BY_EMPLOYER", "EXPIRED", "CANCELLED_MUTUAL"];

let failures = 0;
function expectEq(label: string, actual: unknown, expected: unknown) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}: ${String(actual)}${ok ? "" : ` (expected ${String(expected)})`}`);
}

async function now() {
  return BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
}
async function travelTo(timestamp: bigint) {
  await ethers.provider.send("evm_setNextBlockTimestamp", [Number(timestamp)]);
  await ethers.provider.send("evm_mine", []);
}
async function send(txPromise: Promise<{ wait(): Promise<unknown> }>) {
  const tx = await txPromise;
  await tx.wait();
}
async function newHiredJob(label: string, category = CAFE) {
  const start = (await now()) + 24n * HOUR;
  const end = start + 8n * HOUR;
  const jobId = await escrow.nextJobId();
  const termsHash = termsHashFor(label);
  await send(escrow.connect(employer).createJob(WAGE, start, end, category, termsHash));
  await send(escrow.connect(employer).hireWorker(jobId, worker.address));
  // The UI reads the current offer's nonce and passes the terms hash it computed from the shown terms.
  const offerNonce = (await escrow.getJob(jobId)).offerNonce;
  await send(escrow.connect(worker).acceptHire(jobId, offerNonce, termsHash));
  return { jobId, start, end, termsHash };
}
async function jobLogs(jobId: bigint) {
  const logs = await ethers.provider.getLogs({
    address: escrowAddress,
    fromBlock: record.deployBlock,
    toBlock: "latest",
    topics: [null, ethers.zeroPadValue(ethers.toBeHex(jobId), 32)],
  });
  return logs.map((l) => escrow.interface.parseLog(l)!);
}
async function finalActor(jobId: bigint) {
  return (await jobLogs(jobId)).find((e) => e.name === "JobFinalized")!.args.actor as string;
}
async function revertName(call: Promise<unknown>) {
  try {
    await call;
    return "no revert";
  } catch (e) {
    return escrow.interface.parseError((e as { data: string }).data)?.name ?? "revert";
  }
}
async function lockedSum() {
  let sum = 0n;
  for (let id = 1n; id < (await escrow.nextJobId()); id++) {
    const job = await escrow.getJob(id);
    if ([1n, 2n, 3n, 4n].includes(job.status)) sum += job.wage;
  }
  return sum;
}
async function eventNames(jobId: bigint) {
  return (await jobLogs(jobId)).map((e) => e.name).join(" > ");
}

console.log(`Local smoke test on chain ${chainId}, JobEscrow ${escrowAddress}`);

// Setup: admin grants the employer role; employer funds itself from the faucet and approves.
if (!(await escrow.isEmployer(employer.address))) await send(escrow.connect(admin).grantEmployer(employer.address));
await send(token.connect(employer).faucet());
await send(token.connect(employer).approve(escrowAddress, ethers.MaxUint256));
expectEq("employer role granted by admin", await escrow.isEmployer(employer.address), true);

// 1) Normal completion approval
console.log("1) create > offer > accept > approveCompletion");
{
  const job = await newHiredJob("approve");
  const stored = await escrow.getJob(job.jobId);
  expectEq("stored workCategoryCode / termsHash", `${stored.workCategoryCode}/${stored.termsHash}`, `${CAFE}/${job.termsHash}`);
  const created = (await jobLogs(job.jobId)).find((e) => e.name === "JobCreated")!;
  expectEq("JobCreated workCategoryCode / termsHash", `${created.args.workCategoryCode}/${created.args.termsHash}`, `${CAFE}/${job.termsHash}`);
  const before = await token.balanceOf(worker.address);
  await travelTo(job.end);
  await send(escrow.connect(employer).approveCompletion(job.jobId));
  const j = await escrow.getJob(job.jobId);
  expectEq("status / completion", `${STATUS[Number(j.status)]}/${COMPLETION[Number(j.completionType)]}`, "PAID/NORMAL");
  expectEq("worker received wage", (await token.balanceOf(worker.address)) - before, WAGE);
  expectEq("JobFinalized actor = employer", await finalActor(job.jobId), employer.address);
  console.log(`  events: ${await eventNames(job.jobId)}`);
}

// 2) 72h timeout claim via node time travel
console.log("2) create > offer > accept > (72h, no response) > claimPayment");
{
  const job = await newHiredJob("timeout");
  const deadline = await escrow.paymentDeadline(job.jobId);
  expectEq("paymentDeadline = workEnd + 72h", deadline, job.end + 72n * HOUR);
  await travelTo(deadline - 2n); // next tx is mined at deadline - 1
  const early = await revertName(escrow.connect(worker).claimPayment.staticCall(job.jobId));
  expectEq("claim before deadline reverts", early, "DeadlineNotReached");
  await travelTo(deadline);
  const before = await token.balanceOf(worker.address);
  await send(escrow.connect(worker).claimPayment(job.jobId));
  const j = await escrow.getJob(job.jobId);
  expectEq("status / completion", `${STATUS[Number(j.status)]}/${COMPLETION[Number(j.completionType)]}`, "PAID/TIMEOUT");
  expectEq("worker received wage", (await token.balanceOf(worker.address)) - before, WAGE);
  expectEq("JobFinalized actor = worker", await finalActor(job.jobId), worker.address);
}

// 3) Dispute and mutually agreed settlement (refund)
console.log("3) create > offer > accept > raiseDispute > propose(refund) > agree");
{
  const job = await newHiredJob("dispute", RESTAURANT);
  expectEq("stored workCategoryCode (restaurant)", (await escrow.getJob(job.jobId)).workCategoryCode, BigInt(RESTAURANT));
  await travelTo(job.start);
  await send(escrow.connect(employer).raiseDispute(job.jobId));
  await send(escrow.connect(employer).proposeSettlement(job.jobId, 2)); // REFUND_EMPLOYER
  const [proposer, nonce, outcome] = await escrow.pendingSettlement(job.jobId);
  expectEq("pending settlement", `${proposer === employer.address}/${nonce}/${outcome}`, "true/1/2");
  const before = await token.balanceOf(employer.address);
  await send(escrow.connect(worker).agreeSettlement(job.jobId, nonce, outcome));
  const j = await escrow.getJob(job.jobId);
  expectEq("status / completion", `${STATUS[Number(j.status)]}/${COMPLETION[Number(j.completionType)]}`, "REFUNDED/DISPUTE_REFUNDED");
  expectEq("employer refunded", (await token.balanceOf(employer.address)) - before, WAGE);
  expectEq("JobFinalized actor = worker (agreed)", await finalActor(job.jobId), worker.address);
  console.log(`  events: ${await eventNames(job.jobId)}`);
}

// 4) Mutual cancellation before work start
console.log("4) create > offer > accept > requestCancellation > agreeCancellation");
{
  const job = await newHiredJob("mutual cancel");
  await send(escrow.connect(worker).requestCancellation(job.jobId));
  expectEq("pendingCancellationRequester", await escrow.pendingCancellationRequester(job.jobId), worker.address);
  const nonce = (await escrow.getJob(job.jobId)).cancelNonce;
  const before = await token.balanceOf(employer.address);
  await send(escrow.connect(employer).agreeCancellation(job.jobId, nonce));
  const j = await escrow.getJob(job.jobId);
  expectEq("status / completion", `${STATUS[Number(j.status)]}/${COMPLETION[Number(j.completionType)]}`, "CANCELLED/CANCELLED_MUTUAL");
  expectEq("employer refunded", (await token.balanceOf(employer.address)) - before, WAGE);
  expectEq("JobFinalized actor = employer (agreed)", await finalActor(job.jobId), employer.address);
}

// 5) Offer versioning: responses for an earlier offer do not apply to a re-offer to the same worker
console.log("5) create > offer(1) > withdraw(1) > re-offer(2) > stale accept(1) fails > wrong terms fails > accept(2)");
{
  const start = (await now()) + 24n * HOUR;
  const jobId = await escrow.nextJobId();
  const termsHash = termsHashFor("re-offer");
  await send(escrow.connect(employer).createJob(WAGE, start, start + 8n * HOUR, CAFE, termsHash));
  await send(escrow.connect(employer).hireWorker(jobId, worker.address));
  await send(escrow.connect(employer).withdrawOffer(jobId, 1));
  await send(escrow.connect(employer).hireWorker(jobId, worker.address));
  expectEq("offerNonce after re-offer", (await escrow.getJob(jobId)).offerNonce, 2n);
  expectEq("stale accept(1)", await revertName(escrow.connect(worker).acceptHire.staticCall(jobId, 1, termsHash)), "OfferNonceMismatch");
  expectEq("accept(2) with other terms", await revertName(escrow.connect(worker).acceptHire.staticCall(jobId, 2, termsHashFor("other"))), "TermsHashMismatch");
  expectEq("stale reject(1)", await revertName(escrow.connect(worker).rejectOffer.staticCall(jobId, 1)), "OfferNonceMismatch");
  expectEq("stale withdraw(1)", await revertName(escrow.connect(employer).withdrawOffer.staticCall(jobId, 1)), "OfferNonceMismatch");
  await send(escrow.connect(worker).acceptHire(jobId, 2, termsHash));
  const j = await escrow.getJob(jobId);
  expectEq("status after accept(2)", STATUS[Number(j.status)], "HIRED");
  const offerLogs = await ethers.provider.getLogs({
    address: escrowAddress,
    fromBlock: record.deployBlock,
    toBlock: "latest",
    topics: [null, ethers.zeroPadValue(ethers.toBeHex(jobId), 32)],
  });
  const linked = offerLogs
    .map((l) => escrow.interface.parseLog(l)!)
    .filter((e) => e.name !== "JobCreated")
    .map((e) => `${e.name}(${e.args.nonce})`)
    .join(" > ");
  expectEq("offer events with nonce", linked, "WorkerOffered(1) > OfferWithdrawn(1) > WorkerOffered(2) > WorkerHired(2)");
  const hiredEvent = offerLogs.map((l) => escrow.interface.parseLog(l)!).find((e) => e.name === "WorkerHired")!;
  expectEq("WorkerHired termsHash = recorded", hiredEvent.args.termsHash, termsHash);
  // close it so the invariant check below covers a settled job too
  await send(escrow.connect(worker).requestCancellation(jobId));
  await send(escrow.connect(employer).agreeCancellation(jobId, (await escrow.getJob(jobId)).cancelNonce));
}

// 6) Creation input checks over RPC (no state change)
console.log("6) createJob accepts work categories 1..5, rejects 0 / 6 / 7 and a zero terms hash (static calls)");
{
  const start = (await now()) + 24n * HOUR;
  const end = start + 8n * HOUR;
  const nextId = await escrow.nextJobId();
  for (let code = 1; code <= MAX_CATEGORY; code++) {
    const id = await escrow.connect(employer).createJob.staticCall(WAGE, start, end, code, termsHashFor("x"));
    expectEq(`category ${code} accepted`, id, nextId);
  }
  for (const code of [0, 6, 7]) {
    expectEq(`category ${code}`, await revertName(escrow.connect(employer).createJob.staticCall(WAGE, start, end, code, termsHashFor("x"))), "InvalidWorkCategory");
  }
  expectEq("zero terms hash", await revertName(escrow.connect(employer).createJob.staticCall(WAGE, start, end, CAFE, ethers.ZeroHash)), "InvalidTermsHash");
}

// Fund invariant over everything on this deployment
const balance = await token.balanceOf(escrowAddress);
const locked = await lockedSum();
expectEq("escrow balance == unsettled deposits", balance, locked);

await connection.close();
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log("All local smoke checks passed.");
}
