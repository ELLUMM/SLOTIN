// Deterministic request interleavings for wallet linking: a request is paused at a fixed point (test
// hook), other requests run to completion, then the paused request resumes.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import express from "express";
import { type HDNodeWallet, Wallet } from "ethers";
import { issueToken } from "../src/auth/jwt.ts";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { PUBLIC_HARDHAT_ADDRESSES } from "../src/config/env.ts";
import type { Db } from "../src/db/client.ts";
import { errorHandler } from "../src/http/errors.ts";
import { walletRoutes } from "../src/wallet/routes.ts";
import { bearer, emptyTestDb, type Json, localEnv, TEST_APP_ORIGIN, TEST_JWT_SECRET } from "./helpers.ts";

/** A gate a paused request waits on; `reached` resolves when the request arrives at the pause point. */
function gate() {
  let open!: () => void;
  let arrived!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (arrived = r));
  return { open, reached, wait: async () => (arrived(), opened) };
}

describe("wallet linking: forced interleavings", () => {
  let db: Db;
  let base: string;
  let close: () => Promise<void>;
  const hooks: { beforeIssue?: () => Promise<void>; afterConsume?: () => Promise<void> } = {};

  beforeEach(async () => {
    db = await emptyTestDb();
    delete hooks.beforeIssue;
    delete hooks.afterConsume;
    const env = localEnv();
    const record = await loadDeploymentRecord(env.deploymentFile);
    const app = express();
    app.use(express.json());
    app.use(
      walletRoutes({
        db,
        jwtSecret: TEST_JWT_SECRET,
        appOrigin: TEST_APP_ORIGIN,
        chainId: record.chainId,
        relayerAddress: PUBLIC_HARDHAT_ADDRESSES[19],
        walletNonceTtlSeconds: 300,
        rateLimit: { windowSeconds: 900, walletNonceUser: 100 },
        now: Date.now,
        testHooks: hooks,
      }),
    );
    app.use(errorHandler(() => {}));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((r) => server.close(() => r()));
  });
  afterEach(async () => {
    await close();
    await db.$disconnect();
  });

  const post = async (path: string, token: string, body: unknown): Promise<{ status: number; body: Json }> => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...bearer(token) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const account = async () => {
    const user = await db.user.create({ data: { email: "a@example.com", passwordHash: "x", role: "WORKER" } });
    return { id: user.id, token: issueToken(user.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 3600 }, Math.floor(Date.now() / 1000)).token };
  };
  const issue = (token: string, w: HDNodeWallet) => post("/wallet/nonce", token, { address: w.address });
  const validUnused = (userId: number) => db.walletNonce.count({ where: { userId, usedAt: null, expiresAt: { gt: new Date() } } });

  it("link consumed nonce A -> nonce B issued -> link resumes and succeeds: no valid unused nonce remains", async () => {
    const a = await account();
    const w = Wallet.createRandom();
    const nA = (await issue(a.token, w)).body;
    const g = gate();
    hooks.afterConsume = g.wait;
    const linking = post("/wallet/link", a.token, { nonce: nA.nonce, signature: await w.signMessage(nA.message) });
    await g.reached; // A is consumed and committed; the link request is paused before the signature check
    delete hooks.afterConsume;
    assert.notEqual((await db.walletNonce.findUniqueOrThrow({ where: { nonce: nA.nonce } })).usedAt, null);
    const nB = await issue(a.token, Wallet.createRandom()); // the account has no wallet yet: B is issued
    assert.equal(nB.status, 201);
    g.open();
    const linked = await linking;
    // the consumption of A was the decision point: the earlier request may still complete the link
    assert.equal(linked.status, 200);
    assert.equal(linked.body.user.walletAddress, w.address);
    assert.equal(await validUnused(a.id), 0, "B was invalidated by the link");
    const useB = await post("/wallet/link", a.token, { nonce: nB.body.nonce, signature: "0x" + "11".repeat(65) });
    assert.equal(useB.body.error.code, "INVALID_NONCE");
  });

  it("link consumed nonce A -> nonce B issued -> link resumes with a bad signature: A stays used, B stays valid", async () => {
    const a = await account();
    const w = Wallet.createRandom();
    const nA = (await issue(a.token, w)).body;
    const g = gate();
    hooks.afterConsume = g.wait;
    const linking = post("/wallet/link", a.token, { nonce: nA.nonce, signature: await Wallet.createRandom().signMessage(nA.message) });
    await g.reached;
    delete hooks.afterConsume;
    const nB = (await issue(a.token, w)).body;
    g.open();
    const failed = await linking;
    assert.equal(failed.body.error.code, "INVALID_SIGNATURE");
    assert.notEqual((await db.walletNonce.findUniqueOrThrow({ where: { nonce: nA.nonce } })).usedAt, null, "A not rolled back");
    assert.equal(await validUnused(a.id), 1);
    assert.equal((await post("/wallet/link", a.token, { nonce: nB.nonce, signature: await w.signMessage(nB.message) })).status, 200);
    assert.equal(await validUnused(a.id), 0);
  });

  it("nonce request authenticated before a link completes, issued after it: refused, no unused nonce remains", async () => {
    const a = await account();
    const w = Wallet.createRandom();
    const nA = (await issue(a.token, w)).body;
    const g = gate();
    hooks.beforeIssue = g.wait;
    const issuing = issue(a.token, Wallet.createRandom()); // user row (no wallet) already loaded by requireAuth
    await g.reached;
    delete hooks.beforeIssue;
    assert.equal((await post("/wallet/link", a.token, { nonce: nA.nonce, signature: await w.signMessage(nA.message) })).status, 200);
    g.open();
    const late = await issuing;
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, "WALLET_ALREADY_LINKED");
    assert.equal(await validUnused(a.id), 0);
  });
});
