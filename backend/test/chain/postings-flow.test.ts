/**
 * MVP M3 against real contracts on the isolated test node (npm run test:chain): posting draft -> approve +
 * createJob (employer wallet, direct) -> activation from the real JobCreated event -> application checked
 * against a real CareerSBT -> hire check -> hireWorker -> acceptHire with the terms hash -> revoked worker
 * refused. Users' transactions are sent by unlocked test-node accounts standing in for MetaMask.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, keccak256, type JsonRpcSigner } from "ethers";
import { CONSENT_DOMAIN, CONSENT_TYPES, domainFor } from "../../../shared/career/typed-data.ts";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import { ethersCareerChain } from "../../src/chain/career.ts";
import { ethersJobChain } from "../../src/chain/jobs.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { POLICY_HASH, testCareer } from "../career-helpers.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { makeUser, type TestUser } from "../review-helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547") throw new Error("run with `npm run test:chain` (isolated node on port 8547)");
const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never[]; bytecode: string };

describe("postings -> application -> hire with real JobEscrow and CareerSBT (isolated test node)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let api: TestApi;
  let escrow: Contract;
  let token: Contract;
  let sbt: Contract;
  let bossSigner: JsonRpcSigner;
  let workerSigner: JsonRpcSigner;
  let boss: TestUser;
  let worker: TestUser;
  let workplaceId: number;

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    const accounts: string[] = await provider.send("eth_accounts", []);
    const admin = await provider.getSigner(0);
    bossSigner = await provider.getSigner(5);
    workerSigner = await provider.getSigner(6);
    const fwd = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
    const mock = await artifact("contracts/MockToken.sol/MockToken.json");
    const esc = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
    const car = await artifact("contracts/CareerSBT.sol/CareerSBT.json");
    const forwarder = await (await new ContractFactory(fwd.abi, fwd.bytecode, admin).deploy("SlotInTestForwarder")).waitForDeployment();
    const t = await (await new ContractFactory(mock.abi, mock.bytecode, admin).deploy(await forwarder.getAddress())).waitForDeployment();
    const e = await (await new ContractFactory(esc.abi, esc.bytecode, admin).deploy(await t.getAddress(), await forwarder.getAddress())).waitForDeployment();
    const s = await (await new ContractFactory(car.abi, car.bytecode, admin).deploy(accounts[0], POLICY_HASH, await forwarder.getAddress())).waitForDeployment();
    escrow = new Contract(await e.getAddress(), esc.abi, admin);
    token = new Contract(await t.getAddress(), mock.abi, admin);
    sbt = new Contract(await s.getAddress(), car.abi, admin);
    await (await escrow.getFunction("grantEmployer")(accounts[5])).wait();
    const record = {
      chainId: 31337,
      deployBlock: 0,
      forwarderDomain: { name: "SlotInTestForwarder", version: "1" },
      contracts: { Forwarder: { address: await forwarder.getAddress(), abi: fwd.abi }, MockToken: { address: await t.getAddress(), abi: mock.abi }, JobEscrow: { address: await e.getAddress(), abi: esc.abi } },
    } as unknown as DeploymentRecord;
    const careerChain = ethersCareerChain({ provider, address: await s.getAddress(), abi: car.abi, chainId: 31337, policyHash: POLICY_HASH, deployBlock: 0 });
    db = await emptyTestDb();
    api = await startTestApi(db, {
      record,
      roles: { admin: () => escrow.getFunction("admin")() as Promise<string>, isEmployer: (a) => escrow.getFunction("isEmployer")(a) as Promise<boolean> },
      jobs: ethersJobChain({ provider, escrow: await e.getAddress(), abi: esc.abi, chainId: 31337, token: await t.getAddress() }),
      career: testCareer(careerChain),
    });
    boss = await makeUser(db, "boss@example.test", "EMPLOYER", { wallet: accounts[5] });
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: accounts[6] });
    const w = await db.workplace.create({ data: { ownerId: boss.id, businessNumber: "1111111119" } });
    const sub = await db.workplaceSubmission.create({ data: { workplaceId: w.id, name: "가상 편의점", address: "서울시 가상구 1", workCategoryCode: 3, status: "APPROVED" } });
    await db.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: sub.id, approvedBusinessNumber: "1111111119" } });
    workplaceId = w.id;
    // the worker's CareerSBT: 4 months in category 3 (consent signed by the worker's wallet)
    const months = 4n << 32n;
    const jsonCid = "bafkrei" + "a".repeat(52);
    const jsonHash = keccak256(new TextEncoder().encode("test credential"));
    const deadline = BigInt((await provider.getBlock("latest"))!.timestamp + 3600);
    const value = { owner: accounts[6], tokenId: 0n, targetVersion: 1n, jsonHash, cidHash: keccak256(new TextEncoder().encode(jsonCid)), months, policyHash: POLICY_HASH, nonce: 0n, deadline };
    const sig = await workerSigner.signTypedData(domainFor(CONSENT_DOMAIN, 31337, await s.getAddress()), CONSENT_TYPES, value);
    await (await sbt.getFunction("issue")(accounts[6], jsonHash, jsonCid, months, deadline, sig)).wait();
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);

  it("draft -> approve + createJob -> activation from the real event -> apply -> hire check -> hireWorker -> acceptHire; revoked worker refused", async () => {
    const now = BigInt((await provider.getBlock("latest"))!.timestamp);
    const d = await req("POST", "/postings", { workplaceId, title: "야간 대타", wage: "100000", workStart: String(now + 86400n), workEnd: String(now + 90000n), externalMonthsMin: 3 }, boss);
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const c = d.body.createJob;
    const asBoss = escrow.connect(bossSigner) as Contract;
    await (await (token.connect(bossSigner) as Contract).getFunction("faucet")()).wait();
    await (await (token.connect(bossSigner) as Contract).getFunction("approve")(await escrow.getAddress(), c.wage)).wait();
    const tx = await asBoss.getFunction("createJob")(c.wage, c.workStart, c.workEnd, c.workCategoryCode, c.termsHash);
    await tx.wait();
    const a = await req("POST", `/postings/${d.body.posting.id}/activate`, { txHash: tx.hash }, boss);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const jobId = a.body.posting.chainJobId;
    assert.deepEqual([a.body.posting.job.status, a.body.posting.integrity.ok, a.body.posting.open], ["FUNDED", true, true]);

    assert.equal((await req("POST", `/postings/${d.body.posting.id}/applications`, {}, worker)).status, 201);
    const check = await req("POST", `/postings/${d.body.posting.id}/hire-check`, { workerId: worker.id }, boss);
    assert.equal(check.status, 200, JSON.stringify(check.body));
    await (await asBoss.getFunction("hireWorker")(jobId, check.body.hireWorker.worker)).wait();
    // withdraw the offer, then offer the same worker again (offer #2); a response to offer #1 is refused
    const p0 = d.body.posting.id;
    assert.equal((await req("GET", `/postings/${p0}`, undefined, boss)).body.posting.open, false);
    await (await asBoss.getFunction("withdrawOffer")(jobId, 1)).wait();
    const reopened = (await req("GET", `/postings/${p0}`, undefined, boss)).body.posting;
    assert.deepEqual([reopened.job.status, reopened.open], ["FUNDED", true]);
    const again = await req("POST", `/postings/${p0}/hire-check`, { workerId: worker.id }, boss);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    await (await asBoss.getFunction("hireWorker")(jobId, again.body.hireWorker.worker)).wait();
    const stale = await req("GET", `/postings/${p0}`, undefined, worker);
    assert.equal(stale.body.posting.job.offerNonce, 2);
    await assert.rejects((async () => (await (escrow.connect(workerSigner) as Contract).getFunction("acceptHire")(jobId, 1, keccak256(new TextEncoder().encode(stale.body.posting.termsJson)))).wait())());
    const offered = await req("GET", "/applications", undefined, worker);
    assert.equal(offered.body.applications[0].offeredToMe, true);
    const job = offered.body.applications[0].posting.job;
    // the worker accepts with the hash of the terms they read (computed on their side from termsJson)
    const detail = await req("GET", `/postings/${d.body.posting.id}`, undefined, worker);
    const termsHash = keccak256(new TextEncoder().encode(detail.body.posting.termsJson));
    await (await (escrow.connect(workerSigner) as Contract).getFunction("acceptHire")(jobId, job.offerNonce, termsHash)).wait();
    assert.equal((await req("GET", `/postings/${d.body.posting.id}`, undefined, worker)).body.posting.job.status, "HIRED");

    // a second posting: the worker's credential is revoked before applying
    const d2 = await req("POST", "/postings", { workplaceId, title: "주말", wage: "100000", workStart: String(now + 86400n), workEnd: String(now + 90000n), externalMonthsMin: 0 }, boss);
    const c2 = d2.body.createJob;
    await (await (token.connect(bossSigner) as Contract).getFunction("approve")(await escrow.getAddress(), c2.wage)).wait();
    const tx2 = await asBoss.getFunction("createJob")(c2.wage, c2.workStart, c2.workEnd, c2.workCategoryCode, c2.termsHash);
    await tx2.wait();
    assert.equal((await req("POST", `/postings/${d2.body.posting.id}/activate`, { txHash: tx2.hash }, boss)).status, 200);
    // the first posting's transaction cannot activate the second posting
    assert.equal((await req("POST", `/postings/${d2.body.posting.id}/activate`, { txHash: tx.hash }, boss)).body.error.code, "INVALID_STATE");
    await (await sbt.getFunction("revoke")(1n, 1n)).wait();
    const refused = await req("POST", `/postings/${d2.body.posting.id}/applications`, {}, worker);
    assert.equal(refused.body.error.code, "NOT_QUALIFIED");
    assert.match(refused.body.error.message, /CREDENTIAL_REVOKED/);
  });
});
