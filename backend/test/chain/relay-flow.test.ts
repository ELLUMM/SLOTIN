/**
 * Gas sponsoring end to end on the isolated test node (npm run test:chain, port 8547; DECISIONS.md §9-9,
 * §16 F). Employer and worker are fresh wallets that never hold ETH: they only sign EIP-712 requests, the
 * backend's relayer (node account #19) submits them through the real ERC2771Forwarder and pays the gas.
 *   - full trade: faucet -> approve(wage) -> createJob -> activation -> apply -> hireWorker -> acceptHire ->
 *     (time travel, allowed only on this node) -> approveCompletion; then the worker's own CareerSBT
 *     revocation (revokeByHolder) — user ETH stays 0, SLOT moves only by the wage, the relayer's ETH drop
 *     equals the gas cost recorded for its transactions
 *   - refusals: forged signature, from != the signed-in wallet, reused request, expired, unlisted function,
 *     admin functions, wrong role, approve to another spender / other amount, gas above the cap, simulation
 *     failure (decoded custom error), faucet / daily limits, fee cap, platform budget; explicit retry
 *   - no block for a long time (local node): the deadline reference is max(latest block, server clock),
 *     the forwarder's own expiry is decoded, the receipt's block is returned for refreshing the screens,
 *     faucet limits are per account
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, keccak256, parseEther, Wallet } from "ethers";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor } from "../../../shared/career/typed-data.ts";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import { ethersCareerChain } from "../../src/chain/career.ts";
import { ethersJobChain } from "../../src/chain/jobs.ts";
import { ethersRelayNetwork, FORWARD_REQUEST_TYPES, type RelayNetwork } from "../../src/chain/relay.ts";
import { BACKEND_ROOT, DEFAULT_RELAY, type RelayConfig } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { fakeCareerRecord, FakeCareerChain, POLICY_HASH, testCareer } from "../career-helpers.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { makeUser, type TestUser } from "../review-helpers.ts";
import { issueToken } from "../../src/auth/jwt.ts";
import { bearer, TEST_JWT_SECRET } from "../helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547") throw new Error("run with `npm run test:chain` (isolated node on port 8547)");
const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never[]; bytecode: string };
const WAGE = parseEther("100");

describe("gas sponsoring through POST /relay (isolated test node, zero-ETH users)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let net: RelayNetwork;
  let escrow: Contract;
  let token: Contract;
  let sbt: Contract;
  let forwarder: Contract;
  let bossKey: Wallet;
  let workerKey: Wallet;
  let otherKey: Wallet;
  let boss: TestUser;
  let worker: TestUser;
  let other: TestUser;
  let workplaceId: number;
  const apis: TestApi[] = [];
  let api: TestApi;
  let start: (limits?: Partial<RelayConfig>, confirmations?: number) => Promise<TestApi>;

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    const accounts: string[] = await provider.send("eth_accounts", []);
    const admin = await provider.getSigner(0);
    const fwd = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
    const mock = await artifact("contracts/MockToken.sol/MockToken.json");
    const esc = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
    const car = await artifact("contracts/CareerSBT.sol/CareerSBT.json");
    const f = await (await new ContractFactory(fwd.abi, fwd.bytecode, admin).deploy("SlotInForwarder")).waitForDeployment();
    const t = await (await new ContractFactory(mock.abi, mock.bytecode, admin).deploy(await f.getAddress())).waitForDeployment();
    const e = await (await new ContractFactory(esc.abi, esc.bytecode, admin).deploy(await t.getAddress(), await f.getAddress())).waitForDeployment();
    const s = await (await new ContractFactory(car.abi, car.bytecode, admin).deploy(accounts[0], POLICY_HASH, await f.getAddress())).waitForDeployment();
    forwarder = new Contract(await f.getAddress(), fwd.abi, provider);
    escrow = new Contract(await e.getAddress(), esc.abi, admin);
    token = new Contract(await t.getAddress(), mock.abi, provider);
    sbt = new Contract(await s.getAddress(), car.abi, admin);
    bossKey = Wallet.createRandom() as unknown as Wallet;
    workerKey = Wallet.createRandom() as unknown as Wallet;
    otherKey = Wallet.createRandom() as unknown as Wallet;
    await (await escrow.getFunction("grantEmployer")(bossKey.address)).wait();
    const record = {
      chainId: 31337,
      deployBlock: 0,
      forwarderDomain: { name: "SlotInForwarder", version: "1" },
      contracts: { Forwarder: { address: await f.getAddress(), abi: fwd.abi }, MockToken: { address: await t.getAddress(), abi: mock.abi }, JobEscrow: { address: await e.getAddress(), abi: esc.abi } },
    } as unknown as DeploymentRecord;
    const careerChain = ethersCareerChain({ provider, address: await s.getAddress(), abi: car.abi, chainId: 31337, policyHash: POLICY_HASH, deployBlock: 0 });
    const career = testCareer(careerChain, { record: { ...fakeCareerRecord(new FakeCareerChain(accounts[0])), address: await s.getAddress(), abi: car.abi } });
    net = await ethersRelayNetwork({ provider, forwarder: await f.getAddress(), chainId: 31337, domain: { name: "SlotInForwarder", version: "1" }, relayer: { kind: "node-account", index: 19 } });
    db = await emptyTestDb();
    start = async (limits = {}, confirmations?: number) => {
      const a = await startTestApi(db, {
        ...(confirmations === undefined ? {} : { chainConfirmations: confirmations }),
        record,
        relayerAddress: net.relayer,
        roles: { admin: () => escrow.getFunction("admin")() as Promise<string>, isEmployer: (x) => escrow.getFunction("isEmployer")(x) as Promise<boolean> },
        jobs: ethersJobChain({ provider, escrow: await e.getAddress(), abi: esc.abi, chainId: 31337, token: await t.getAddress() }),
        career,
        relay: { net, limits: { ...DEFAULT_RELAY, receiptTimeoutMs: 30_000, ...limits } },
      });
      apis.push(a);
      return a;
    };
    api = await start();
    boss = await makeUser(db, "boss@example.test", "EMPLOYER", { wallet: bossKey.address });
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: workerKey.address });
    other = await makeUser(db, "other@example.test", "WORKER", { wallet: otherKey.address });
    const w = await db.workplace.create({ data: { ownerId: boss.id, businessNumber: "1111111119" } });
    const sub = await db.workplaceSubmission.create({ data: { workplaceId: w.id, name: "가상 편의점", address: "서울시 가상구 1", workCategoryCode: 3, status: "APPROVED" } });
    await db.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: sub.id, approvedBusinessNumber: "1111111119" } });
    workplaceId = w.id;
    // the worker's CareerSBT (4 months in category 3): the admin issues it directly with the worker's consent
    const months = 4n << 32n;
    const jsonCid = "bafkrei" + "a".repeat(52);
    const jsonHash = keccak256(new TextEncoder().encode("test credential"));
    const deadline = BigInt((await provider.getBlock("latest"))!.timestamp + 3600);
    const value = { owner: workerKey.address, tokenId: 0n, targetVersion: 1n, jsonHash, cidHash: keccak256(new TextEncoder().encode(jsonCid)), months, policyHash: POLICY_HASH, nonce: 0n, deadline };
    const sig = await workerKey.signTypedData(domainFor(CONSENT_DOMAIN, 31337, await s.getAddress()), CONSENT_TYPES, value);
    await (await sbt.getFunction("issue")(workerKey.address, jsonHash, jsonCid, months, deadline, sig)).wait();
  });
  after(async () => {
    for (const a of apis) await a.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser, a = api) => a.request(method, p, body, user.headers);
  const now = async () => BigInt((await provider.getBlock("latest"))!.timestamp);
  /** A ForwardRequest signed by `key` (EIP-712, the same as MetaMask's eth_signTypedData_v4). */
  async function signed(key: Wallet, target: Contract, fn: string, args: unknown[], over: { gas?: bigint; deadline?: bigint; from?: string; nonce?: bigint; data?: string } = {}) {
    const from = over.from ?? key.address;
    const data = over.data ?? target.interface.encodeFunctionData(fn, args);
    const msg = { from, to: await target.getAddress(), value: 0n, gas: over.gas ?? 120_000n, nonce: over.nonce ?? ((await forwarder.getFunction("nonces")(from)) as bigint), deadline: over.deadline ?? (await now()) + 600n, data };
    const signature = await key.signTypedData(net.domain, FORWARD_REQUEST_TYPES, msg);
    return { from, to: msg.to, value: "0", gas: msg.gas.toString(), deadline: msg.deadline.toString(), data, signature };
  }
  const relay = (user: TestUser, request: unknown, a = api) => req("POST", "/relay", { request }, user, a);
  const ok = async (user: TestUser, request: unknown) => {
    const r = await relay(user, request);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.relay.status, "SUCCEEDED");
    return r.body.relay as { txHash: string; gasCostWei: string; id: number };
  };
  const eth = (a: string) => provider.getBalance(a);
  const slot = async (a: string) => (await token.getFunction("balanceOf")(a)) as bigint;

  let jobId: bigint;

  it("zero-ETH employer and worker complete a trade and the worker revokes their own credential; only the relayer pays gas", async () => {
    const startBlock = await provider.getBlockNumber();
    const relayerBefore = await provider.getBalance(net.relayer, startBlock);
    // employer: faucet, then a posting with approve(exact wage) + createJob, activated from the relayed tx
    await ok(boss, await signed(bossKey, token, "faucet", []));
    assert.equal(await slot(bossKey.address), parseEther("1000"));
    const t0 = await now();
    const d = await req("POST", "/postings", { workplaceId, title: "야간 대타", wage: WAGE.toString(), workStart: String(t0 + 3600n), workEnd: String(t0 + 7200n), externalMonthsMin: 3 }, boss);
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const c = d.body.createJob;
    await ok(boss, await signed(bossKey, token, "approve", [await escrow.getAddress(), c.wage]));
    const created = await ok(boss, await signed(bossKey, escrow, "createJob", [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash], { gas: 300_000n }));
    const act = await req("POST", `/postings/${d.body.posting.id}/activate`, { txHash: created.txHash }, boss);
    assert.equal(act.status, 200, JSON.stringify(act.body));
    jobId = BigInt(act.body.posting.chainJobId);
    // worker applies; employer offers through the relay (the backend's hiring check runs on the relayed call)
    assert.equal((await req("POST", `/postings/${d.body.posting.id}/applications`, {}, worker)).status, 201);
    await ok(boss, await signed(bossKey, escrow, "hireWorker", [jobId, workerKey.address]));
    const terms = (await req("GET", `/postings/${d.body.posting.id}`, undefined, worker)).body.posting.termsJson as string;
    await ok(worker, await signed(workerKey, escrow, "acceptHire", [jobId, 1, keccak256(new TextEncoder().encode(terms))]));
    assert.equal(Number((await escrow.getFunction("getJob")(jobId)).status), 3); // HIRED
    // after the work ends (time travel on this isolated node only), the employer approves and pays
    await provider.send("evm_increaseTime", [7300]);
    await provider.send("evm_mine", []);
    await ok(boss, await signed(bossKey, escrow, "approveCompletion", [jobId], { gas: 200_000n }));
    assert.equal(Number((await escrow.getFunction("getJob")(jobId)).status), 5); // PAID
    // the worker gives up the own CareerSBT (recorded reason optional), relayed revokeByHolder
    const prep = await req("POST", "/credentials/revocations", { reasonDetail: "더 이상 사용하지 않음" }, worker);
    assert.equal(prep.status, 201, JSON.stringify(prep.body));
    const rv = await ok(worker, await signed(workerKey, sbt, "revokeByHolder", [1n, 1]));
    const conf = await req("POST", `/credentials/revocations/${prep.body.revocation.id}/submitted`, { txHash: rv.txHash }, worker);
    assert.equal(conf.body.revocation.state, "CONFIRMED", JSON.stringify(conf.body));
    const mine = await req("GET", "/credentials/revocations", undefined, worker);
    assert.deepEqual([mine.body.credential.status, mine.body.history[0].by], ["REVOKED", "HOLDER"]);

    // money: users never held ETH; SLOT moved only by the wage; the relayer paid exactly the recorded gas
    assert.equal(await eth(bossKey.address), 0n);
    assert.equal(await eth(workerKey.address), 0n);
    assert.equal(await slot(bossKey.address), parseEther("1000") - WAGE);
    assert.equal(await slot(workerKey.address), WAGE);
    assert.equal(await slot(await escrow.getAddress()), 0n);
    const rows = await db.relayRequest.findMany({ where: { status: "SUCCEEDED" } });
    assert.equal(rows.length, 7);
    const recorded = rows.reduce((acc, r) => acc + BigInt(r.gasCostWei!), 0n);
    for (const r of rows) {
      const rc = (await provider.getTransactionReceipt(r.txHash!))!;
      assert.equal(BigInt(r.gasCostWei!), rc.gasUsed * rc.gasPrice, `row ${r.id} ${r.functionName}`);
    }
    const endBlock = await provider.getBlockNumber();
    const spentOnChain = relayerBefore - (await provider.getBalance(net.relayer, endBlock));
    assert.equal(spentOnChain, recorded, `relayer spend between blocks ${startBlock} and ${endBlock}`);
    // every relayed transaction was sent by the relayer to the forwarder; the actors are the signers
    for (const r of rows) {
      const tx = (await provider.getTransaction(r.txHash!))!;
      assert.equal(tx.from, net.relayer);
      assert.equal(tx.to, await forwarder.getAddress());
    }
    const finalized = (await escrow.queryFilter(escrow.filters.JobFinalized(jobId)))[0] as unknown as { args: { actor: string } };
    assert.equal(finalized.args.actor, bossKey.address);
    const limits = await req("GET", "/relay/limits", undefined, worker);
    assert.deepEqual([limits.body.usage.general, limits.body.usage.generalLimit], [2, 30]); // acceptHire + revokeByHolder
  });

  it("refusals: forgery, wrong sender, reuse, expiry, unlisted / admin functions, roles, approve rules, gas cap, failing call", async () => {
    const code = async (user: TestUser, request: unknown, a = api) => {
      const r = await relay(user, request, a);
      return [r.status, r.body.error?.code, r.body.error?.message] as const;
    };
    // forged: signed by another wallet but claiming to be from the worker
    const forged = await signed(otherKey, token, "faucet", [], { from: workerKey.address });
    assert.equal((await code(worker, forged))[1], "RELAY_INVALID_SIGNATURE");
    // from is not the signed-in user's wallet
    assert.equal((await code(other, await signed(workerKey, token, "faucet", [])))[1], "RELAY_FROM_MISMATCH");
    // the same (already executed) request again: recognised and refused; the forwarder nonce moved on
    const first = await db.relayRequest.findFirstOrThrow({ where: { functionName: "MockToken.faucet" } });
    const used = JSON.parse(first.requestJson);
    assert.equal((await code(boss, used))[1], "RELAY_ALREADY_USED");
    // expired
    assert.equal((await code(other, await signed(otherKey, token, "faucet", [], { deadline: (await now()) - 1n })))[1], "RELAY_EXPIRED");
    // beyond the signature validity
    assert.equal((await code(other, await signed(otherKey, token, "faucet", [], { deadline: (await now()) + 3600n })))[1], "RELAY_DEADLINE");
    // unlisted function and admin functions (JobEscrow and CareerSBT)
    assert.equal((await code(boss, await signed(bossKey, token, "transfer", [otherKey.address, 1n])))[1], "RELAY_NOT_ALLOWED");
    assert.equal((await code(boss, await signed(bossKey, escrow, "grantEmployer", [otherKey.address])))[1], "RELAY_NOT_ALLOWED");
    assert.equal((await code(worker, await signed(workerKey, sbt, "revoke", [1n, 2])))[1], "RELAY_NOT_ALLOWED");
    // a contract outside the deployment records
    assert.equal((await code(boss, { ...(await signed(bossKey, token, "faucet", [])), to: otherKey.address }))[1], "RELAY_NOT_ALLOWED");
    // trailing bytes after the call (spoofing the appended sender) are refused
    const tail = token.interface.encodeFunctionData("faucet", []) + workerKey.address.slice(2);
    assert.equal((await code(other, await signed(otherKey, token, "faucet", [], { data: tail })))[1], "RELAY_NOT_ALLOWED");
    // role: a worker cannot have employer calls sponsored
    assert.equal((await code(worker, await signed(workerKey, escrow, "hireWorker", [jobId, otherKey.address])))[1], "RELAY_NOT_ALLOWED");
    // acceptHire is sponsored only for a worker whose CareerSBT is ACTIVE (C decision 2026-11-28): `other` has none
    const noSbt = await code(other, await signed(otherKey, escrow, "acceptHire", [jobId, 1, keccak256("0x01")]));
    assert.deepEqual([noSbt[0], noSbt[1]], [409, "NOT_QUALIFIED"]);
    // approve: another spender / an amount that is no draft's wage
    assert.equal((await code(boss, await signed(bossKey, token, "approve", [otherKey.address, WAGE])))[1], "RELAY_CHECK_FAILED");
    assert.equal((await code(boss, await signed(bossKey, token, "approve", [await escrow.getAddress(), 12345n])))[1], "RELAY_CHECK_FAILED");
    // createJob not matching a draft
    assert.equal((await code(boss, await signed(bossKey, escrow, "createJob", [WAGE, (await now()) + 999n, (await now()) + 9999n, 3, keccak256("0x01")], { gas: 300_000n })))[1], "RELAY_CHECK_FAILED");
    // gas above the function's cap
    assert.equal((await code(other, await signed(otherKey, token, "faucet", [], { gas: 5_000_000n })))[1], "RELAY_GAS_CAP");
    // hireWorker of an address that never applied (backend hiring check), on a fresh posting
    const t0 = await now();
    const d = await req("POST", "/postings", { workplaceId, title: "주말", wage: WAGE.toString(), workStart: String(t0 + 3600n), workEnd: String(t0 + 7200n), externalMonthsMin: 0 }, boss);
    const c = d.body.createJob;
    await ok(boss, await signed(bossKey, token, "approve", [await escrow.getAddress(), c.wage]));
    const created = await ok(boss, await signed(bossKey, escrow, "createJob", [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash], { gas: 300_000n }));
    const job2 = BigInt((await req("POST", `/postings/${d.body.posting.id}/activate`, { txHash: created.txHash }, boss)).body.posting.chainJobId);
    assert.equal((await code(boss, await signed(bossKey, escrow, "hireWorker", [job2, otherKey.address])))[1], "NOT_AN_APPLICANT");
    // the worker revoked their own CareerSBT above: acceptHire is refused by the pre-check (ACTIVE SBT), before simulation
    const revokedAccept = await code(worker, await signed(workerKey, escrow, "acceptHire", [job2, 7, keccak256("0x01")]));
    assert.deepEqual(revokedAccept.slice(0, 2), [409, "NOT_QUALIFIED"]);
    assert.match(revokedAccept[2], /CREDENTIAL_REVOKED/);
    // a call the contract refuses: decoded from the simulation, nothing sent, the row REJECTED (job2 is not hired)
    const bad = await code(boss, await signed(bossKey, escrow, "approveCompletion", [job2]));
    assert.deepEqual(bad.slice(0, 2), [409, "RELAY_SIMULATION_FAILED"]);
    assert.match(bad[2], /InvalidStatus/);
    // revoking someone else's token / an already revoked one
    assert.equal((await code(other, await signed(otherKey, sbt, "revokeByHolder", [1n, 2])))[1], "RELAY_CHECK_FAILED");
    assert.equal((await code(worker, await signed(workerKey, sbt, "revokeByHolder", [1n, 2])))[1], "RELAY_SIMULATION_FAILED");
    // refused requests never reached the chain: no relayer transaction for them
    assert.equal(await db.relayRequest.count({ where: { status: "REJECTED", txHash: { not: null } } }), 0);
  });

  it("limits: faucet per account, daily per-user limit, fee cap, platform budget; explicit retry of a refused request", async () => {
    const code = async (user: TestUser, request: unknown, a = api) => {
      const r = await relay(user, request, a);
      return r.body.error?.code ?? r.body.relay?.status;
    };
    // faucet: worker accounts are limited (a limit of 0 refuses before anything is sent); employers are not,
    // whatever the configured limit (the employer already used it once)
    const noFaucet = await start({ faucetDailyLimit: 0 });
    assert.equal(await code(worker, await signed(workerKey, token, "faucet", []), noFaucet), "RELAY_FAUCET_LIMIT");
    assert.equal(await code(boss, await signed(bossKey, token, "faucet", []), noFaucet), "SUCCEEDED");
    // a stricter daily limit (1): the worker already used 2 general calls
    const strict = await start({ workerDailyLimit: 1 });
    assert.equal(await code(worker, await signed(workerKey, escrow, "rejectOffer", [jobId, 1]), strict), "RELAY_LIMIT");
    // 25 h later the window has moved (the worker's rows are dated back; the login token stays valid): the
    // limit no longer applies (the call itself then fails on-chain)
    await db.relayRequest.updateMany({ where: { userId: worker.id }, data: { requestedAt: new Date(Date.now() - 25 * 3600 * 1000) } });
    assert.equal(await code(worker, await signed(workerKey, escrow, "rejectOffer", [jobId, 1]), strict), "RELAY_SIMULATION_FAILED");
    // fee cap below the network fee: refused before sending; the same signed request succeeds on explicit retry
    const cheap = await start({ maxFeePerGasWei: 1n, maxPriorityFeePerGasWei: 1n });
    const r = await relay(other, await signed(otherKey, token, "faucet", []), cheap);
    assert.equal(r.body.error.code, "RELAY_FEE_CAP");
    const row = await db.relayRequest.findFirstOrThrow({ where: { userId: other.id, functionName: "MockToken.faucet" }, orderBy: { id: "desc" } });
    assert.deepEqual([row.status, row.txHash, row.attemptCount], ["REJECTED", null, 0]);
    // platform budget: 1 wei per day is already spent
    const poor = await start({ dailyBudgetWei: 1n });
    const again = await req("POST", `/relay/requests/${row.id}/retry`, {}, other, poor);
    assert.equal(again.body.error.code, "RELAY_BUDGET");
    // explicit retry with normal limits: same row, attemptCount 1, executed
    const retried = await req("POST", `/relay/requests/${row.id}/retry`, {}, other);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual([retried.body.relay.id, retried.body.relay.status, retried.body.relay.attemptCount], [row.id, "SUCCEEDED", 1]);
    assert.equal(await slot(otherKey.address), parseEther("1000"));
    assert.equal(await eth(otherKey.address), 0n);
    // a succeeded request cannot be retried; others cannot see or retry it
    assert.equal((await req("POST", `/relay/requests/${row.id}/retry`, {}, other)).body.error.code, "INVALID_STATE");
    assert.equal((await req("POST", `/relay/requests/${row.id}/retry`, {}, worker)).status, 404);
    assert.equal((await req("GET", `/relay/requests/${row.id}`, undefined, worker)).status, 404);
    assert.equal((await req("GET", "/relay/requests", undefined, other)).body.requests[0].id, row.id);
    // signed-out requests are refused
    assert.equal((await fetch(`${api.base}/relay`, { method: "POST" })).status, 401);
  });

  it("no block for a long time: deadline from max(latest block, server clock); stale-block signatures refused; block for refresh; faucet per account", async () => {
    // the node mines only with transactions: let 15 minutes pass on its clock without mining a block
    const latest = (await provider.getBlock("latest"))!;
    await provider.send("evm_increaseTime", [900]);
    const stale = await start();
    stale.clock.now = (latest.timestamp + 900) * 1000; // the backend's clock agrees with the next block's time
    const at = (u: TestUser) => ({ ...u, headers: bearer(issueToken(u.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 7200 }, latest.timestamp + 840).token) });
    const w = at(worker);
    assert.equal((await provider.getBlock("latest"))!.number, latest.number); // still no new block
    // signed the old way (latest block + 600): already past the next block's time -> refused before anything is sent
    const oldWay = await relay(w, await signed(workerKey, token, "faucet", [], { deadline: BigInt(latest.timestamp) + 600n }), stale);
    assert.deepEqual([oldWay.status, oldWay.body.error.code], [400, "RELAY_EXPIRED"]);
    // a deadline beyond max(latest block, server clock) + validity (+ 60 s) is refused as well
    const tooLong = await relay(w, await signed(workerKey, token, "faucet", [], { deadline: BigInt(latest.timestamp + 900 + 600 + 61) }), stale);
    assert.deepEqual([tooLong.status, tooLong.body.error.code], [400, "RELAY_DEADLINE"]);
    // the forwarder itself judges by the next block's time; its refusal is decoded (not "forwarder check")
    const expiredReq = await signed(otherKey, token, "faucet", [], { deadline: BigInt(latest.timestamp) + 1n });
    const sim = await net.simulate({ ...expiredReq, value: 0n, gas: BigInt(expiredReq.gas), deadline: BigInt(expiredReq.deadline) }, () => null);
    assert.equal(sim.ok, false);
    assert.match((sim as { reason: string }).reason, /^ERC2771ForwarderExpiredRequest/);
    // signed the new way (max(latest block, now) + 600): accepted and executed
    const deadline = BigInt(Math.max(latest.timestamp, Math.floor(stale.clock.now / 1000)) + 600);
    const before = await slot(workerKey.address);
    const r = await relay(w, await signed(workerKey, token, "faucet", [], { deadline }), stale);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.relay.status, "SUCCEEDED");
    // the receipt's block is returned: reading at (or after) it shows the new balance; before it, the old one
    const n = r.body.relay.blockNumber as number;
    assert.equal(n, (await provider.getTransactionReceipt(r.body.relay.txHash))!.blockNumber);
    assert.equal((await token.getFunction("balanceOf")(workerKey.address, { blockTag: n })) as bigint, before + parseEther("1000"));
    assert.equal((await token.getFunction("balanceOf")(workerKey.address, { blockTag: n - 1 })) as bigint, before);
    assert.ok((await provider.getBlockNumber()) >= n);
    assert.equal(await eth(workerKey.address), 0n);
    // faucet limits are per account: the worker's use does not touch the employer's, and vice versa
    // (read with the real-clock API: the stale API's clock follows this node, which earlier test files moved days ahead)
    const lw = (await req("GET", "/relay/limits", undefined, worker)).body.usage;
    const lb = (await req("GET", "/relay/limits", undefined, boss)).body.usage;
    assert.deepEqual([lw.faucet, lw.faucetAvailable], [1, false]);
    assert.ok(Math.abs(new Date(lw.faucetNextAt).getTime() - (Date.now() + 24 * 3600 * 1000)) < 120_000);
    assert.deepEqual([lb.faucetLimit, lb.faucetAvailable, lb.faucetNextAt], [null, true, null]); // employers: no faucet limit (they used it already)
    assert.ok(lb.faucet >= 1);
    assert.equal(lb.generalRemaining, lb.generalLimit - lb.general);
    // refused / rejected requests never count: the old-way and too-long requests left no rows
    assert.equal(await db.relayRequest.count({ where: { userId: worker.id, functionName: "MockToken.faucet" } }), 1);
  });
  it("a signature with a stale forwarder nonce (a wallet provider that has not caught up) is refused before anything is sent", async () => {
    const escAddr = await escrow.getAddress();
    // a signature with a nonce the wallet provider reported before it caught up (one behind): refused before anything is sent
    const n = (await forwarder.getFunction("nonces")(bossKey.address)) as bigint;
    const rows = await db.relayRequest.count();
    const stale = await relay(boss, await signed(bossKey, token, "approve", [escAddr, 0n], { nonce: n - 1n }));
    assert.deepEqual([stale.status, stale.body.error?.code], [400, "RELAY_INVALID_SIGNATURE"]);
    assert.equal(await db.relayRequest.count(), rows);
  });

  it("one deposit per draft with 2 confirmations: activation waits, a retry is refused, recovery links once; a duplicate job is listed and refunded", async () => {
    const api2 = await start({}, 2);
    const escAddr = await escrow.getAddress();
    await ok(boss, await signed(bossKey, token, "faucet", []));
    const t0 = await now();
    const d = await req("POST", "/postings", { workplaceId, title: "중복 방지", wage: WAGE.toString(), workStart: String(t0 + 3600n), workEnd: String(t0 + 7200n), externalMonthsMin: 0 }, boss, api2);
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const c = d.body.createJob;
    const args = [c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash];
    const relay2 = (request: unknown) => relay(boss, request, api2);
    assert.equal((await relay2(await signed(bossKey, token, "approve", [escAddr, c.wage]))).body.relay.status, "SUCCEEDED");
    const created = await relay2(await signed(bossKey, escrow, "createJob", args, { gas: 300_000n }));
    assert.equal(created.body.relay.status, "SUCCEEDED", JSON.stringify(created.body));
    const jobsBefore = (await escrow.getFunction("nextJobId")()) as bigint;
    // 1 confirmation: not linked yet, and not a failure
    assert.equal((await req("POST", `/postings/${d.body.posting.id}/activate`, { txHash: created.body.relay.txHash }, boss, api2)).body.error.code, "TX_PENDING");
    assert.equal((await req("POST", `/postings/${d.body.posting.id}/recover`, {}, boss, api2)).body.recovery.state, "PENDING");
    // a retry of the same draft is refused before it is sent (approve and createJob)
    assert.equal((await relay2(await signed(bossKey, escrow, "createJob", args, { gas: 300_000n }))).body.error.code, "DRAFT_ALREADY_DEPOSITED");
    assert.equal((await relay2(await signed(bossKey, token, "approve", [escAddr, c.wage]))).body.error.code, "DRAFT_ALREADY_DEPOSITED");
    assert.equal(await escrow.getFunction("nextJobId")(), jobsBefore); // no second job
    await provider.send("evm_mine", []);
    const r = await req("POST", `/postings/${d.body.posting.id}/recover`, {}, boss, api2);
    assert.equal(r.body.recovery.state, "ACTIVE", JSON.stringify(r.body));
    const linkedId = r.body.recovery.jobId as string;
    assert.equal((await req("POST", `/postings/${d.body.posting.id}/recover`, {}, boss, api2)).body.recovery.jobId, linkedId);
    // a duplicate made outside SlotIn (the employer's own transaction, like a deposit before this check existed)
    const admin = await provider.getSigner(0);
    await (await admin.sendTransaction({ to: bossKey.address, value: parseEther("1") })).wait();
    const bossSigner = bossKey.connect(provider);
    // the employer's first own transactions (account nonces 0 and 1, set explicitly: no cached nonce read)
    await (await (token.connect(bossSigner) as Contract).getFunction("approve")(escAddr, c.wage, { nonce: 0 })).wait();
    await (await (escrow.connect(bossSigner) as Contract).getFunction("createJob")(...args, { nonce: 1 })).wait();
    await provider.send("evm_mine", []);
    const list = await req("GET", "/employer/unlinked-jobs", undefined, boss, api2);
    const dup = list.body.jobs.find((j: { reason: string; postingId: number }) => j.postingId === d.body.posting.id);
    assert.ok(dup !== undefined, JSON.stringify(list.body));
    assert.deepEqual([dup.reason, dup.action, dup.postingActive], ["DUPLICATE", "cancelJob", true]);
    assert.notEqual(dup.jobId, linkedId);
    const before = await slot(bossKey.address);
    assert.equal((await relay2(await signed(bossKey, escrow, "cancelJob", [BigInt(dup.jobId)], { gas: 200_000n }))).body.relay.status, "SUCCEEDED");
    assert.equal((await slot(bossKey.address)) - before, WAGE);
    const after2 = await req("GET", "/employer/unlinked-jobs", undefined, boss, api2);
    assert.equal(after2.body.jobs.some((j: { jobId: string }) => j.jobId === dup.jobId), false);
    // refunding again is refused by the simulation (nothing sent); the linked posting is unchanged
    assert.equal((await relay2(await signed(bossKey, escrow, "cancelJob", [BigInt(dup.jobId)], { gas: 200_000n }))).body.error.code, "RELAY_SIMULATION_FAILED");
    assert.equal((await db.jobPosting.findUniqueOrThrow({ where: { id: d.body.posting.id } })).chainJobId, linkedId);
  });
});
