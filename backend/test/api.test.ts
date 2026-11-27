import assert from "node:assert/strict";
import { unavailableJobs } from "./job-helpers.ts";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import express from "express";
import type { JsonRpcProvider } from "ethers";
import { createApp } from "../src/app.ts";
import { type DeploymentRecord, loadDeploymentRecord } from "../src/chain/deployment.ts";
import { createDb, type Db } from "../src/db/client.ts";
import { AppError, errorHandler } from "../src/http/errors.ts";
import { testCareer } from "./career-helpers.ts";
import { EvidenceStore } from "../src/storage/evidence.ts";
import { localEnv, requireLocalNode, TEST_DATABASE_URL, unavailableRoles } from "./helpers.ts";

// JSON response bodies are checked field by field in the tests
type Json = any;
const json = async (r: Response): Promise<Json> => r.json();

async function serve(app: express.Express) {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("HTTP API: /health, /config, errors", () => {
  const env = localEnv();
  let provider: JsonRpcProvider;
  let record: DeploymentRecord;
  let api: Awaited<ReturnType<typeof serve>>;
  let db: Db;
  let common: Omit<Parameters<typeof createApp>[0], "network" | "record" | "provider">;

  before(async () => {
    provider = await requireLocalNode();
    record = await loadDeploymentRecord(env.deploymentFile);
    db = createDb(TEST_DATABASE_URL);
    const accounts: string[] = await provider.send("eth_accounts", []);
    common = {
      jobs: unavailableJobs,
      db,
      auth: env.auth,
      relayerAddress: accounts[19],
      signatureTtlSeconds: 600,
      log: () => {},
      roles: unavailableRoles,
      store: new EvidenceStore(path.join(os.tmpdir(), "slotin-api-test-unused")),
      career: testCareer(),
    };
    api = await serve(createApp({ network: "localhost", record, provider, ...common }));
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  it("GET /health reports the latest block time from the chain next to the server time", async () => {
    const res = await fetch(`${api.base}/health`);
    assert.equal(res.status, 200);
    const body = await json(res);
    const latest = await provider.getBlock("latest");
    assert.equal(body.status, "ok");
    assert.equal(body.chainId, 31337);
    assert.ok(Math.abs(Number(body.chainTime) - latest!.timestamp) <= 1);
    assert.match(body.serverTime, /^\d+$/);
  });

  it("GET /config serves the public deployment settings only", async () => {
    const res = await fetch(`${api.base}/config`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body).sort(), ["careerSBT", "chainId", "contracts", "deployBlock", "forwarderDomain", "network", "signatureTtlSeconds"]);
    assert.deepEqual(Object.keys(body.careerSBT).sort(), ["abi", "address", "consentPolicyHash", "deployBlock", "eip712Domain", "ipfs"]);
    assert.equal(body.chainId, record.chainId);
    assert.equal(body.signatureTtlSeconds, 600);
    for (const name of ["Forwarder", "MockToken", "JobEscrow"] as const) {
      assert.deepEqual(Object.keys(body.contracts[name]).sort(), ["abi", "address"]);
      assert.equal(body.contracts[name].address, record.contracts[name].address);
      assert.deepEqual(body.contracts[name].abi, record.contracts[name].abi);
    }
    assert.deepEqual(body.forwarderDomain, {
      name: "SlotInForwarder",
      version: "1",
      chainId: record.chainId,
      verifyingContract: record.contracts.Forwarder.address,
    });
    // nothing private: no RPC URL, database URL, relayer settings or keys
    for (const secret of ["8545", "127.0.0.1", "file:", ".db", "RELAYER", "PRIVATE", "DATABASE", "rpc", "JWT", env.auth.jwtSecret]) {
      assert.ok(!text.includes(secret), secret);
    }
  });

  it("unknown routes and invalid JSON bodies get JSON errors", async () => {
    const notFound = await fetch(`${api.base}/nope`);
    assert.equal(notFound.status, 404);
    assert.equal((await json(notFound)).error.code, "NOT_FOUND");
    const badJson = await fetch(`${api.base}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);
    assert.equal((await json(badJson)).error.code, "INVALID_JSON");
  });

  it("GET /health answers 503 when the chain is unreachable (no server-time fallback); /config still works", async () => {
    const down = { getBlock: async (): Promise<never> => Promise.reject(new Error("ECONNREFUSED")) };
    const offline = await serve(createApp({ network: "localhost", record, provider: down, ...common }));
    try {
      const res = await fetch(`${offline.base}/health`);
      assert.equal(res.status, 503);
      assert.equal((await json(res)).error.code, "CHAIN_UNAVAILABLE");
      assert.equal((await fetch(`${offline.base}/config`)).status, 200);
    } finally {
      await offline.close();
    }
  });

  it("unexpected errors become a generic 500 without details; AppError keeps its code", async () => {
    const logged: unknown[] = [];
    const app = express();
    app.get("/boom", () => {
      throw new Error("leaky detail https://rpc.example/secret-key");
    });
    app.get("/teapot", () => {
      throw new AppError(418, "TEAPOT", "short and stout");
    });
    app.use(errorHandler((_m, e) => logged.push(e)));
    const s = await serve(app);
    try {
      const boom = await fetch(`${s.base}/boom`);
      assert.equal(boom.status, 500);
      const text = await boom.text();
      assert.deepEqual(JSON.parse(text), { error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
      assert.ok(!text.includes("secret-key"));
      assert.equal(logged.length, 1); // logged on the server side
      const teapot = await fetch(`${s.base}/teapot`);
      assert.deepEqual(await json(teapot), { error: { code: "TEAPOT", message: "short and stout" } });
    } finally {
      await s.close();
    }
  });
});
