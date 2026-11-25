/**
 * Exercises the deployed contracts over the local node's JSON-RPC (not the in-process test network):
 * normal approval, 72h timeout claim (via evm_setNextBlockTimestamp), dispute + settlement, mutual
 * cancellation, offer versioning (stale responses after a re-offer), work category / terms hash
 * recording and checking, the actor recorded in JobFinalized, and gas sponsoring: zero-ETH users sign
 * EIP-712 requests and a relayer account submits them through the ERC2771Forwarder (flows 7-9).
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

const [admin, employer, worker, relayer] = await ethers.getSigners();
const escrow = await ethers.getContractAt("JobEscrow", record.contracts.JobEscrow.address);
const token = await ethers.getContractAt("MockToken", record.contracts.MockToken.address);
const escrowAddress = record.contracts.JobEscrow.address;
const forwarder = await ethers.getContractAt("ERC2771Forwarder", record.contracts.Forwarder.address);
const forwarderAddress = record.contracts.Forwarder.address;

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

// 7) Gas sponsoring: zero-ETH employer and worker, relayer pays (ERC-2771 via the recorded forwarder)
console.log("7) relayed: faucet > approve(exact) > createJob > hire > accept > approveCompletion by zero-ETH users");
const FORWARD_REQUEST_TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
};
const DOMAIN = { ...record.forwarderDomain, chainId, verifyingContract: forwarderAddress };
const TTL = 600n; // 10-minute signature validity (policy default)
type Signer = { address: string; signTypedData: typeof admin.signTypedData };
let relayerSpent = 0n;

async function signReq(user: Signer, target: { getAddress(): Promise<string>; interface: typeof escrow.interface | typeof token.interface }, fn: string, args: unknown[], deadline?: bigint) {
  const data = (target.interface as typeof escrow.interface).encodeFunctionData(fn as never, args as never);
  const message = {
    from: user.address,
    to: await target.getAddress(),
    value: 0n,
    gas: 500_000n,
    nonce: await forwarder.nonces(user.address),
    deadline: deadline ?? (await now()) + TTL,
    data,
  };
  const signature = await user.signTypedData(DOMAIN, FORWARD_REQUEST_TYPES, message);
  return { from: message.from, to: message.to, value: 0n, gas: message.gas, deadline: message.deadline, data, signature };
}
async function relayed(user: Signer, target: Parameters<typeof signReq>[1], fn: string, args: unknown[]) {
  const request = await signReq(user, target, fn, args);
  const receipt = (await (await forwarder.connect(relayer).execute(request)).wait())!;
  relayerSpent += receipt.gasUsed * receipt.gasPrice;
  return receipt;
}
function forwarderErr(e: unknown) {
  const data = (e as { data?: string }).data;
  return data ? (forwarder.interface.parseError(data)?.name ?? data) : "revert";
}
async function forwarderRevert(call: Promise<unknown>) {
  try {
    await call;
    return "no revert";
  } catch (e) {
    return forwarderErr(e);
  }
}

const empW = ethers.Wallet.createRandom().connect(ethers.provider); // ephemeral keys, never stored
const wkW = ethers.Wallet.createRandom().connect(ethers.provider);
await send(escrow.connect(admin).grantEmployer(empW.address)); // admin acts directly
const relayerEthBefore = await ethers.provider.getBalance(relayer.address);
let metaJob: { jobId: bigint; end: bigint; start: bigint; termsHash: string };
let acceptTxHash = "";
{
  expectEq("zero-ETH users start with 0 ETH", `${await ethers.provider.getBalance(empW.address)}/${await ethers.provider.getBalance(wkW.address)}`, "0/0");
  await relayed(empW, token, "faucet", []);
  expectEq("faucet minted to the signer", await token.balanceOf(empW.address), ethers.parseUnits("1000", 18));
  await relayed(empW, token, "approve", [escrowAddress, WAGE]);
  expectEq("allowance owner = signer, exact wage", await token.allowance(empW.address, escrowAddress), WAGE);

  const start = (await now()) + 24n * HOUR;
  const end = start + 8n * HOUR;
  const termsHash = termsHashFor("relayed");
  const jobId = await escrow.nextJobId();
  await relayed(empW, escrow, "createJob", [WAGE, start, end, RESTAURANT, termsHash]);
  const created = await escrow.getJob(jobId);
  expectEq("createJob employer = signer", created.employer, empW.address);
  expectEq("deposit taken from signer's allowance", await token.allowance(empW.address, escrowAddress), 0n);
  await relayed(empW, escrow, "hireWorker", [jobId, wkW.address]);
  const accept = await relayed(wkW, escrow, "acceptHire", [jobId, 1, termsHash]);
  acceptTxHash = accept.hash;
  metaJob = { jobId, start, end, termsHash };
  await travelTo(end);
  const approveReceipt = await relayed(empW, escrow, "approveCompletion", [jobId]);
  expectEq("approveCompletion tx.from = relayer", approveReceipt.from, relayer.address);
  expectEq("JobFinalized actor = zero-ETH employer (signer)", await finalActor(jobId), empW.address);
  expectEq("worker paid", await token.balanceOf(wkW.address), WAGE);
  expectEq("users still hold 0 ETH", `${await ethers.provider.getBalance(empW.address)}/${await ethers.provider.getBalance(wkW.address)}`, "0/0");
  expectEq("relayer ETH spent == sum(gasUsed x gasPrice)", relayerEthBefore - (await ethers.provider.getBalance(relayer.address)), relayerSpent);
  expectEq("relayer holds no tokens", await token.balanceOf(relayer.address), 0n);
}

// 8) Independent verification of the relayed acceptance from the transaction and receipt only
console.log("8) evidence: recover the worker's EIP-712 signature from the relayed acceptHire transaction");
{
  const tx = (await ethers.provider.getTransaction(acceptTxHash))!;
  const receipt = (await ethers.provider.getTransactionReceipt(acceptTxHash))!;
  const req = forwarder.interface.parseTransaction({ data: tx.data, value: tx.value })!.args[0];
  const executed = receipt.logs
    .filter((l) => l.address === forwarderAddress)
    .map((l) => forwarder.interface.parseLog(l)!)
    .find((e) => e.name === "ExecutedForwardRequest")!;
  const digest = ethers.TypedDataEncoder.hash(DOMAIN, FORWARD_REQUEST_TYPES, {
    from: req.from, to: req.to, value: req.value, gas: req.gas, nonce: executed.args.nonce, deadline: req.deadline, data: req.data,
  });
  const recovered = ethers.recoverAddress(digest, req.signature);
  const inner = escrow.interface.parseTransaction({ data: req.data })!;
  expectEq("tx.from is the relayer", tx.from, relayer.address);
  expectEq("recovered signer = worker", recovered, wkW.address);
  expectEq("signed call = acceptHire(jobId, offerNonce 1, termsHash)", `${inner.name}(${inner.args[0]},${inner.args[1]},${inner.args[2]})`, `acceptHire(${metaJob!.jobId},1,${metaJob!.termsHash})`);
}

// 9) What the relayer path refuses (static calls, nothing mined)
console.log("9) relayed: replay, tampering, expiry and admin functions are refused");
{
  await relayed(wkW, token, "approve", [escrowAddress, 0]); // a request that succeeds ...
  const used = await signReq(wkW, token, "approve", [escrowAddress, 1]);
  await forwarder.connect(relayer).execute(used);
  expectEq("replay of an executed request", await forwarderRevert(forwarder.connect(relayer).execute.staticCall(used)), "ERC2771ForwarderInvalidSigner");
  const fresh = await signReq(wkW, token, "approve", [escrowAddress, 2]);
  const tampered = { ...fresh, data: token.interface.encodeFunctionData("approve", [relayer.address, 2]) };
  expectEq("calldata changed after signing", await forwarderRevert(forwarder.connect(relayer).execute.staticCall(tampered)), "ERC2771ForwarderInvalidSigner");
  const expired = await signReq(wkW, token, "approve", [escrowAddress, 3], (await now()) - 1n);
  expectEq("expired request", await forwarderRevert(forwarder.connect(relayer).execute.staticCall(expired)), "ERC2771ForwarderExpiredRequest");
  const adminReq = await signReq(admin as unknown as Signer, escrow, "grantEmployer", [wkW.address]);
  expectEq("admin grantEmployer via forwarder", await forwarderRevert(forwarder.connect(relayer).execute.staticCall(adminReq)), "FailedCall");
  expectEq("worker has no employer role", await escrow.isEmployer(wkW.address), false);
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
