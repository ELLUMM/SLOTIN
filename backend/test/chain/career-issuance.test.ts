/**
 * Career credential issuance against the real CareerSBT on the isolated test node (npm run test:chain,
 * port 8547; never the development node). The admin's issue / update / revoke transactions are sent by an
 * unlocked test-node account standing in for the admin's MetaMask; the backend only reads the chain.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Contract, ContractFactory, JsonRpcProvider, keccak256, verifyTypedData } from "ethers";
import { type CareerReader, fetchFromGateways, verifyOwnCredential } from "../../../shared/career/verify.ts";
import { exportPublicKey, generateWorkerKeyPair } from "../../../shared/career/container.ts";
import { createRequest, createResponse, encodeResponse, verifyResponse } from "../../../shared/career/presentation.ts";
import type { CareerDeploymentRecord } from "../../../shared/deployment/career.ts";
import { ethersCareerChain } from "../../src/chain/career.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { MemoryCidStore } from "../../src/storage/ipfs.ts";
import { hpke, keyRegistration, type TestCareer, workerConsent, type WorkerSide, workerSide } from "../career-helpers.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { BN, doc, makeUser, sendForm, type TestUser } from "../review-helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8547") throw new Error("run with `npm run test:chain` (isolated node on port 8547)");
const ARTIFACT = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts", "contracts", "CareerSBT.sol", "CareerSBT.json");

describe("career credential issuance with the real CareerSBT (isolated test node)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let api: TestApi;
  let sbt: Contract;
  let career: TestCareer;
  let admin: TestUser;
  let worker: TestUser;
  let w: WorkerSide;
  let runtimeCodeHash: string;
  let closed = false;
  let chainOpts: Parameters<typeof ethersCareerChain>[0];

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    const accounts: string[] = await provider.send("eth_accounts", []);
    const signer = await provider.getSigner(0);
    const artifact = JSON.parse(await fs.readFile(ARTIFACT, "utf8")) as { abi: never[]; bytecode: string };
    const policyHash = keccak256(await fs.readFile(path.resolve(BACKEND_ROOT, "..", "shared", "career", "consent-policy-v1.txt")));
    const deployed = await (await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(accounts[0], policyHash, "0x000000000000000000000000000000000000dEaD")).waitForDeployment(); // no relaying in this test: any non-zero forwarder
    const address = await deployed.getAddress();
    const receipt = await deployed.deploymentTransaction()!.wait();
    sbt = new Contract(address, artifact.abi, signer);
    runtimeCodeHash = keccak256(await provider.getCode(address)); // what the deployment record holds
    // every flow below reads CareerSBT events in ranges of 2 blocks (LOG_CHUNK_BLOCKS), as on a public RPC
    chainOpts = { provider, address, abi: artifact.abi, chainId: 31337, policyHash, deployBlock: receipt!.blockNumber, logChunkBlocks: 2 };
    const chain = ethersCareerChain(chainOpts);
    career = {
      record: { address, abi: artifact.abi, chainId: 31337, deployBlock: receipt!.blockNumber, consentPolicyHash: policyHash, eip712Domain: { name: "SlotIn CareerSBT", version: "1" } } as unknown as CareerDeploymentRecord,
      chain,
      ipfs: new MemoryCidStore(),
      hpke,
      consentTtlSeconds: 3600,
      confirmations: 1,
      approvedRetentionDays: 30,
    };
    db = await emptyTestDb();
    api = await startTestApi(db, { career });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: accounts[0] });
    w = await workerSide();
    worker = await makeUser(db, "worker@example.test", "WORKER", { wallet: w.wallet.address });
    await api.request("PUT", "/encryption-key", await keyRegistration(w, worker.id, chain), worker.headers);
  });
  after(async () => {
    if (!closed) await api?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const req = (method: string, p: string, body: unknown, user: TestUser) => api.request(method, p, body, user.headers);
  async function reviewAndPrepare(months: string[]) {
    const id = (await sendForm(api, "/career-applications", worker, {}, [doc()])).body.application.id;
    await req("PUT", `/admin/career-applications/${id}/items`, { subjectName: "홍길동", items: [{ workplaceName: "가상 편의점", businessNumber: BN.b, workCategoryCode: 3, verifiedMonths: months }] }, admin);
    // the approval prepares the issuance when the worker's key is registered; otherwise prepare separately
    const approved = await req("POST", `/admin/career-applications/${id}/approve`, {}, admin);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    if (approved.body.issuance) return approved.body.issuance;
    const p = await req("POST", "/admin/credentials/issuances", { applicationId: id }, admin);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    return p.body.issuance;
  }
  async function consentAndTx(id: number) {
    const i = (await req("GET", "/credentials/issuances", undefined, worker)).body.issuances.find((x: { id: number }) => x.id === id);
    const c = await workerConsent(w, career.ipfs, career.chain, i);
    assert.equal((await req("POST", `/credentials/issuances/${id}/consent`, c.body, worker)).status, 200);
    const t = (await req("GET", "/admin/credentials/issuances?state=CONSENTED", undefined, admin)).body.issuances.find((x: { id: number }) => x.id === id).tx;
    const tx =
      t.function === "issue"
        ? await sbt.getFunction("issue")(t.owner, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature)
        : await sbt.getFunction("update")(t.tokenId, t.expectedVersion, t.jsonHash, t.jsonCid, t.months, t.deadline, t.signature);
    await tx.wait();
    return { hash: tx.hash as string, jsonHash: c.body.jsonHash };
  }

  it("issue: the contract accepts the consent the backend verified; CONFIRMED from receipt + event + credentialOf; data purged", async () => {
    const p = await reviewAndPrepare(["2025-08", "2025-09"]);
    const { hash, jsonHash } = await consentAndTx(p.id);
    const s = await req("POST", `/admin/credentials/issuances/${p.id}/submitted`, { txHash: hash }, admin);
    assert.equal(s.body.issuance.state, "CONFIRMED", JSON.stringify(s.body));
    const c = await sbt.getFunction("credentialOf")(1n);
    assert.equal(c.jsonHash, jsonHash);
    assert.equal(c.jsonCid, p.jsonCid);
    assert.deepEqual((await sbt.getFunction("monthsOf")(1n)).map(Number), [0, 0, 2, 0, 0]);
    assert.notEqual((await db.careerApplication.findUniqueOrThrow({ where: { id: p.applicationId } })).purgedAt, null);
  });

  it("update with an unreported tx hash is confirmed by the reconciler from the chain's events", async () => {
    const p = await reviewAndPrepare(["2025-08", "2025-09", "2025-10"]);
    assert.deepEqual([p.kind, p.baseVersion, p.targetVersion], ["UPDATE", 1, 2]);
    await consentAndTx(p.id); // not reported
    const r = await req("POST", `/admin/credentials/issuances/${p.id}/reconcile`, {}, admin);
    assert.equal(r.body.issuance.state, "CONFIRMED", JSON.stringify(r.body));
    assert.equal(Number((await sbt.getFunction("credentialOf")(1n)).version), 2);
  });

  it("revoke makes a prepared issuance STALE; a new preparation re-activates the same token with a fresh consent", async () => {
    const p = await reviewAndPrepare(["2025-11"]);
    await (await sbt.getFunction("revoke")(1n, 2n)).wait();
    const r = await req("POST", `/admin/credentials/issuances/${p.id}/reconcile`, {}, admin);
    assert.equal(r.body.issuance.state, "STALE");
    // same application again: built on the revoked version 3
    const again = await req("POST", "/admin/credentials/issuances", { applicationId: p.applicationId }, admin);
    assert.deepEqual([again.body.issuance.baseVersion, again.body.issuance.targetVersion], [3, 4]);
    const { hash } = await consentAndTx(again.body.issuance.id);
    assert.equal((await req("POST", `/admin/credentials/issuances/${again.body.issuance.id}/submitted`, { txHash: hash }, admin)).body.issuance.state, "CONFIRMED");
    const c = await sbt.getFunction("credentialOf")(1n);
    assert.deepEqual([Number(c.version), Number(c.status)], [4, 1]);
  });

  it("My Career Wallet check with the backend and database closed: chain + a separate IPFS gateway only; REVOKED is never valid", async () => {
    // a plain static gateway that is not the SlotIn backend, holding copies of the encrypted objects
    const objects = new Map(career.ipfs.objects);
    let tamper = false;
    const gw: Server = createServer((req, res) => {
      const cid = (req.url ?? "").replace(/^\/ipfs\//, "");
      const bytes = objects.get(cid);
      if (bytes === undefined) return void res.writeHead(404).end();
      const out = Buffer.from(bytes);
      if (tamper) out[out.length - 1] ^= 1;
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(out);
    });
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
    const gateway = `http://127.0.0.1:${(gw.address() as AddressInfo).port}/ipfs/`;
    // close SlotIn: HTTP server and database
    await api.close();
    closed = true;
    await db.$disconnect();
    assert.equal(await fetch(`${api.base}/health`).then(() => "up", () => "down"), "down");

    const reader: CareerReader = {
      chainId: async () => (await provider.getNetwork()).chainId,
      codeHash: async () => keccak256(await provider.getCode(career.chain.address)),
      tokenOf: (o) => sbt.getFunction("tokenOf")(o) as Promise<bigint>,
      ownerOf: (t) => sbt.getFunction("ownerOf")(t) as Promise<string>,
      credentialOf: async (t) => {
        const c = await sbt.getFunction("credentialOf")(t);
        return { jsonHash: c.jsonHash, months: c.months, version: Number(c.version), status: Number(c.status), jsonCid: c.jsonCid };
      },
    };
    const verify = () =>
      verifyOwnCredential({
        owner: w.wallet.address,
        trust: { chainId: 31337, address: career.chain.address, runtimeCodeHash },
        reader,
        fetchObject: (cid) => fetchFromGateways([gateway], cid),
        suite: hpke,
        keys: w.keys,
        keccak256,
      });
    const valid = await verify();
    assert.equal(valid.verdict, "VALID", JSON.stringify(valid.checks));
    assert.equal(valid.version, 4);
    assert.ok(valid.pdf !== null && valid.pdf.length > 0);

    tamper = true;
    const bad = await verify();
    assert.equal(bad.verdict, "INVALID");
    tamper = false;

    // another trust setting (e.g. a look-alike contract) is refused
    const fake = await verifyOwnCredential({ owner: w.wallet.address, trust: { chainId: 31337, address: career.chain.address, runtimeCodeHash: keccak256("0x01") }, reader, fetchObject: (cid) => fetchFromGateways([gateway], cid), suite: hpke, keys: w.keys, keccak256 });
    assert.equal(fake.verdict, "INVALID");

    // external presentation with SlotIn down: request link -> response code -> verifier page checks
    const trust = { chainId: 31337, address: career.chain.address, runtimeCodeHash };
    const fetchObject = (cid: string) => fetchFromGateways([gateway], cid);
    const recipient = await generateWorkerKeyPair();
    const now = Math.floor(Date.now() / 1000);
    const request = createRequest({ trust, recipientPublicKey: await exportPublicKey(recipient.publicKey), nowSeconds: now });
    const c = await reader.credentialOf(1n);
    const response = encodeResponse(
      await createResponse({
        request,
        trust,
        owner: w.wallet.address,
        tokenId: 1n,
        credentialVersion: c.version,
        jsonHash: c.jsonHash,
        jsonCid: c.jsonCid,
        document: valid.document!,
        jsonObject: (await fetchObject(c.jsonCid))!.bytes,
        pdfObject: (await fetchObject(valid.document!.evidence.cid))!.bytes,
        keys: w.keys,
        suite: hpke,
        keccak256,
        nowSeconds: now,
        sign: (d, t, v) => w.wallet.signTypedData(d, t, v),
      }),
    );
    const present = (at: number) => verifyResponse({ code: response, request, recipient, trust, reader, fetchObject, suite: hpke, keccak256, recoverTypedData: verifyTypedData, nowSeconds: at });
    const shown = await present(now + 5);
    assert.equal(shown.verdict, "VALID", JSON.stringify(shown.checks.filter((x) => !x.ok)));
    assert.equal((await present(request.expiresAt)).verdict, "EXPIRED");

    // revoked on-chain: the files still decrypt and match, but the credential is not valid
    await (await sbt.getFunction("revoke")(1n, 4n)).wait();
    assert.equal((await present(now + 5)).verdict, "REVOKED");
    const revoked = await verify();
    assert.equal(revoked.verdict, "REVOKED", JSON.stringify(revoked.checks));
    assert.ok(revoked.pdf !== null);
    assert.equal(revoked.checks.find((c) => c.name === "유효 상태")!.ok, false);
    await new Promise<void>((r) => gw.close(() => r()));
  });

  it("chunked CareerSBT event reads (LOG_CHUNK_BLOCKS) return exactly what one unbounded read returns: no gap, no duplicate", async () => {
    const one = ethersCareerChain({ ...chainOpts, logChunkBlocks: 0 });
    const regs = await one.registrations(w.wallet.address);
    const revs = await one.revocations(1n);
    assert.ok(regs.length >= 3 && revs.length >= 2, `${regs.length} registrations, ${revs.length} revocations`);
    // each event once, in chain order
    assert.equal(new Set(regs.map((r) => `${r.txHash}:${r.version}`)).size, regs.length);
    for (const size of [1, 2, 3, 1000]) {
      const chunked = ethersCareerChain({ ...chainOpts, logChunkBlocks: size });
      assert.deepEqual(await chunked.registrations(w.wallet.address), regs, `registrations, size ${size}`);
      assert.deepEqual(await chunked.revocations(1n), revs, `revocations, size ${size}`);
    }
    assert.deepEqual(await one.registrations("0x000000000000000000000000000000000000bEEF"), []);
  });
});
