/**
 * Compares gasUsed of the same user action called directly vs relayed through the ERC2771Forwarder.
 * Runs on the in-process Hardhat network (no node needed): npm run gas:compare
 *
 * Method: every action is measured twice from the same EVM snapshot, at the same block timestamp,
 * with the same arguments and the same user, once as a direct call and once as forwarder.execute
 * submitted by a relayer. Users' forwarder nonces are already non-zero ("warm") for the main table, and
 * the conditions that change the cost (the user's forwarder nonce and token balance before the call) are
 * printed with each row. A separate faucet matrix isolates the two storage effects:
 *   - the user's token balance 0 -> non-zero (ERC-20 balance slot written for the first time)
 *   - the user's forwarder nonce 0 -> 1 (forwarder nonce slot written for the first time)
 * In every measurement totalSupply is already non-zero.
 * Deployment costs are reported separately from user actions.
 */
import { network } from "hardhat";
import { FORWARDER_NAME } from "./lib/deployment.js";

const { ethers, networkHelpers } = await network.create();
const [admin, employer, worker, relayer, , , , mA, mB, mC, mD] = await ethers.getSigners();

const TYPES = {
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

// --- deployment costs ---------------------------------------------------------------------------
async function deployed<T extends { deploymentTransaction(): { wait(): Promise<{ gasUsed: bigint } | null> } | null }>(
  label: string,
  c: T,
) {
  const r = await c.deploymentTransaction()!.wait();
  deployGas.push([label, r!.gasUsed]);
  return c;
}
const deployGas: [string, bigint][] = [];
const forwarder = await deployed("ERC2771Forwarder", await ethers.deployContract("ERC2771Forwarder", [FORWARDER_NAME]));
const forwarderAddress = await forwarder.getAddress();
const token = await deployed("MockToken", await ethers.deployContract("MockToken", [forwarderAddress]));
const escrow = await deployed("JobEscrow", await ethers.deployContract("JobEscrow", [await token.getAddress(), forwarderAddress]));
const escrowAddress = await escrow.getAddress();
const { chainId } = await ethers.provider.getNetwork();
const domain = { name: FORWARDER_NAME, version: "1", chainId, verifyingContract: forwarderAddress };

type User = typeof employer;
type Target = typeof escrow | typeof token;

async function relayedTx(user: User, target: Target, fn: string, args: unknown[], deadline: bigint) {
  const data = (target.interface as typeof escrow.interface).encodeFunctionData(fn as never, args as never);
  const message = {
    from: user.address,
    to: await target.getAddress(),
    value: 0n,
    gas: 500_000n,
    nonce: await forwarder.nonces(user.address),
    deadline,
    data,
  };
  const signature = await user.signTypedData(domain, TYPES, message);
  const request = { from: message.from, to: message.to, value: 0n, gas: message.gas, deadline, data, signature };
  return (await (await forwarder.connect(relayer).execute(request)).wait())!;
}
async function directTx(user: User, target: Target, fn: string, args: unknown[]) {
  const c = target.connect(user) as unknown as Record<string, (...a: unknown[]) => Promise<{ wait(): Promise<{ gasUsed: bigint }> }>>;
  return (await (await c[fn](...args)).wait())!;
}
async function latest() {
  return BigInt(await networkHelpers.time.latest());
}

const rows: { label: string; direct: bigint; relayed: bigint; nonce: bigint; balance: bigint }[] = [];
/** Measures `fn` direct and relayed from the same snapshot; `at` fixes the block timestamp of both. */
async function measure(label: string, user: User, target: Target, fn: string, args: unknown[], at?: bigint) {
  const ts = at ?? (await latest()) + 10n;
  const nonce = await forwarder.nonces(user.address);
  const balance = await token.balanceOf(user.address);
  const snapshot = await networkHelpers.takeSnapshot();
  await networkHelpers.time.setNextBlockTimestamp(ts);
  const direct = (await directTx(user, target, fn, args)).gasUsed;
  await snapshot.restore();
  await networkHelpers.time.setNextBlockTimestamp(ts);
  const relayed = (await relayedTx(user, target, fn, args, ts + 600n)).gasUsed;
  await snapshot.restore();
  rows.push({ label, direct, relayed, nonce, balance });
}

// --- setup: role, tokens, warm forwarder nonces ----------------------------------------------------
const WAGE = ethers.parseUnits("100", 18);
const TERMS = ethers.id("gas compare terms");
await escrow.connect(admin).grantEmployer(employer.address);
await token.connect(employer).faucet();
for (const u of [employer, worker]) {
  await relayedTx(u, token, "approve", [relayer.address, 0n], (await latest()) + 600n); // nonce 0 -> 1 (warm)
}

// --- user actions -----------------------------------------------------------------------------------
await measure("faucet (balance already > 0)", employer, token, "faucet", []);
await measure("approve(JobEscrow, wage) 0 -> wage", employer, token, "approve", [escrowAddress, WAGE]);
await token.connect(employer).approve(escrowAddress, 4n * WAGE);

const start = (await latest()) + 24n * 3600n;
const end = start + 8n * 3600n;
await measure("createJob", employer, escrow, "createJob", [WAGE, start, end, 1n, TERMS]);
for (let i = 0; i < 3; i++) await escrow.connect(employer).createJob(WAGE, start, end, 1n, TERMS); // jobs 1 (A), 2 (C), 3 (D)

await measure("hireWorker", employer, escrow, "hireWorker", [1n, worker.address]);
for (const id of [1n, 2n, 3n]) await escrow.connect(employer).hireWorker(id, worker.address);

await measure("acceptHire", worker, escrow, "acceptHire", [1n, 1n, TERMS]);
for (const id of [1n, 2n, 3n]) await escrow.connect(worker).acceptHire(id, 1n, TERMS);

await measure("raiseDispute", employer, escrow, "raiseDispute", [3n], start);
await networkHelpers.time.setNextBlockTimestamp(start + 1n);
await escrow.connect(employer).raiseDispute(3n);
await escrow.connect(worker).proposeSettlement(3n, 1n); // PAY_WORKER

await measure("approveCompletion (pays worker)", employer, escrow, "approveCompletion", [1n], end);
await measure("agreeSettlement (pays worker)", employer, escrow, "agreeSettlement", [3n, 1n, 1n], end + 10n);
await measure("claimPayment (after 72h)", worker, escrow, "claimPayment", [2n], end + 72n * 3600n);

// --- faucet matrix: token balance before (0 / >0) x forwarder nonce before (0 / >=1) ------------------
// mA: balance 0, nonce warm | mB: balance 0, nonce 0 | mC: balance >0, nonce warm | mD: balance >0, nonce 0
for (const u of [mC, mD]) await token.connect(u).faucet(); // direct: gives a balance, does not touch the nonce
for (const u of [mA, mC]) await relayedTx(u, token, "approve", [relayer.address, 0n], (await latest()) + 600n); // warm nonce
const matrix: { label: string; user: User; direct: bigint; relayed: bigint }[] = [];
for (const [label, user] of [
  ["balance 0,  nonce already used", mA],
  ["balance 0,  first request (nonce 0)", mB],
  ["balance >0, nonce already used", mC],
  ["balance >0, first request (nonce 0)", mD],
] as const) {
  const snap = await networkHelpers.takeSnapshot();
  const direct = (await directTx(user, token, "faucet", [])).gasUsed;
  await snap.restore();
  const relayed = (await relayedTx(user, token, "faucet", [], (await latest()) + 600n)).gasUsed;
  await snap.restore();
  matrix.push({ label, user, direct, relayed });
}

// --- report -----------------------------------------------------------------------------------------
const pad = (s: string, n: number) => s.padEnd(n);
console.log("Deployment gasUsed");
for (const [label, gas] of deployGas) console.log(`  ${pad(label, 18)} ${gas}`);
console.log("\nUser actions: direct vs relayed (same snapshot, timestamp and arguments)");
console.log(`  ${pad("action", 36)} ${pad("fwd nonce", 10)} ${pad("token bal", 10)} ${pad("direct", 9)} ${pad("relayed", 9)} overhead`);
for (const r of rows) {
  const diff = r.relayed - r.direct;
  const bal = r.balance === 0n ? "0" : ">0";
  console.log(
    `  ${pad(r.label, 36)} ${pad(String(r.nonce), 10)} ${pad(bal, 10)} ${pad(String(r.direct), 9)} ${pad(String(r.relayed), 9)} +${diff} (+${((Number(diff) / Number(r.direct)) * 100).toFixed(1)}%)`,
  );
}
console.log("\nfaucet matrix (totalSupply already > 0; direct calls never touch the forwarder nonce)");
console.log(`  ${pad("condition (user before the call)", 38)} ${pad("direct", 9)} ${pad("relayed", 9)} overhead`);
for (const m of matrix) {
  console.log(`  ${pad(m.label, 38)} ${pad(String(m.direct), 9)} ${pad(String(m.relayed), 9)} +${m.relayed - m.direct}`);
}
const [a, b, c, d] = matrix;
console.log(`  token balance 0 -> >0 costs (direct)        +${a.direct - c.direct}`);
console.log(`  first forwarder nonce write costs (relayed) +${b.relayed - a.relayed} (balance 0), +${d.relayed - c.relayed} (balance >0)`);
