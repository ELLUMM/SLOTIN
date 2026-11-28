/**
 * Deployment readiness (GCP VM + Nginx + Sepolia): Sepolia as a deployment target, trusted reverse proxy for
 * the IP limits (TRUST_PROXY), and the operator's admin account CLI. The localhost behaviour is unchanged.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import bcrypt from "bcrypt";
import { assertExpectedChain, EXPECTED_CHAIN_IDS } from "../../shared/deployment/verify.ts";
import { createAdminAccount } from "../src/auth/admin-account.ts";
import { BACKEND_ROOT, EnvError, isTrustedProxy } from "../src/config/env.ts";
import type { Db } from "../src/db/client.ts";
import { emptyTestDb, localEnv, startTestApi, type TestApi } from "./helpers.ts";

const PASSWORD = "correct horse battery";

describe("deployment targets", () => {
  it("localhost 31337 and sepolia 11155111 are accepted; other networks and wrong chain ids are refused", () => {
    assert.deepEqual(EXPECTED_CHAIN_IDS, { localhost: 31337n, sepolia: 11155111n });
    assert.doesNotThrow(() => assertExpectedChain("localhost", 31337n));
    assert.doesNotThrow(() => assertExpectedChain("sepolia", 11155111n));
    assert.throws(() => assertExpectedChain("sepolia", 31337n), /Chain id mismatch/);
    assert.throws(() => assertExpectedChain("localhost", 11155111n), /Chain id mismatch/);
    assert.throws(() => assertExpectedChain("mainnet", 1n), /not configured for deployment/);
  });
});

describe("TRUST_PROXY setting", () => {
  it("unset by default (TCP peer address); loopback, subnet names, IPs and CIDR ranges accepted", () => {
    assert.equal(localEnv().auth.trustProxy, undefined);
    assert.deepEqual(localEnv({ TRUST_PROXY: "loopback" }).auth.trustProxy, ["loopback"]);
    assert.deepEqual(localEnv({ TRUST_PROXY: " 127.0.0.1, 10.0.0.0/8 ,::1" }).auth.trustProxy, ["127.0.0.1", "10.0.0.0/8", "::1"]);
    for (const ok of ["linklocal", "uniquelocal", "192.168.0.0/16", "fd00::/8"]) assert.equal(isTrustedProxy(ok), true, ok);
  });

  it("refuses values that would trust any client: true, hop counts, wildcards, malformed ranges", () => {
    for (const bad of ["true", "1", "2", "*", "all", "10.0.0.0/33", "::1/129", "10.0.0.0/8/1", "proxy.example", ","]) {
      assert.throws(() => localEnv({ TRUST_PROXY: bad }), (e: unknown) => e instanceof EnvError && /TRUST_PROXY/.test(e.message), bad);
    }
  });
});

describe("IP limits behind a reverse proxy", () => {
  let db: Db;
  let api: TestApi;
  afterEach(async () => {
    await api?.close();
    await db?.$disconnect();
  });
  const login = (xff?: string) => api.request("POST", "/auth/login", { email: "nobody@example.com", password: PASSWORD }, xff === undefined ? undefined : { "x-forwarded-for": xff });

  it("TRUST_PROXY=loopback (Nginx on the host): each client address has its own limit; a client-added X-Forwarded-For prefix is ignored", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ LOGIN_IP_LIMIT: "2", TRUST_PROXY: "loopback" }) });
    // Nginx sets X-Forwarded-For to the client address (the test client connects from loopback = the proxy)
    assert.equal((await login("198.51.100.1")).status, 401);
    assert.equal((await login("198.51.100.1")).status, 401);
    assert.equal((await login("198.51.100.1")).status, 429);
    // another client is not affected
    assert.equal((await login("198.51.100.2")).status, 401);
    // a client sending its own X-Forwarded-For: Nginx appends the real address; the forged entry is not the key
    assert.equal((await login("203.0.113.77, 198.51.100.1")).status, 429);
    assert.equal((await login("198.51.100.1, 198.51.100.2")).status, 401); // key = 198.51.100.2 (2nd request)
    assert.equal((await login("198.51.100.1, 198.51.100.2")).status, 429);
  });

  it("without TRUST_PROXY or from an untrusted peer, X-Forwarded-For never changes the key", async () => {
    for (const trust of [undefined, "10.9.9.9"]) {
      db = await emptyTestDb();
      api = await startTestApi(db, { env: localEnv({ LOGIN_IP_LIMIT: "2", TRUST_PROXY: trust }) });
      assert.equal((await login("198.51.100.1")).status, 401);
      assert.equal((await login("198.51.100.2")).status, 401);
      assert.equal((await login("198.51.100.3")).status, 429, `trust ${trust}`);
      await api.close();
      await db.$disconnect();
    }
  });
});

describe("operator admin account", () => {
  let db: Db;
  afterEach(async () => db?.$disconnect());

  it("adds one ADMIN with the sign-up email and password rules; the password is stored as a hash only", async () => {
    db = await emptyTestDb();
    const worker = await db.user.create({ data: { email: "worker@example.com", passwordHash: "x", role: "WORKER" } });
    const admin = await createAdminAccount(db, { email: "  Admin@Example.COM ", password: PASSWORD });
    const row = await db.user.findUniqueOrThrow({ where: { id: admin.id } });
    assert.equal(row.email, "admin@example.com");
    assert.equal(row.role, "ADMIN");
    assert.notEqual(row.passwordHash, PASSWORD);
    assert.ok(await bcrypt.compare(PASSWORD, row.passwordHash));
    assert.equal(row.walletAddress, null);
    assert.deepEqual(await db.user.findUniqueOrThrow({ where: { id: worker.id } }), worker); // others untouched
  });

  it("refuses an existing email (any case), a short password and an invalid email without writing anything", async () => {
    db = await emptyTestDb();
    const existing = await db.user.create({ data: { email: "taken@example.com", passwordHash: "x", role: "WORKER" } });
    await assert.rejects(createAdminAccount(db, { email: "TAKEN@example.com", password: PASSWORD }), { code: "EMAIL_TAKEN" });
    await assert.rejects(createAdminAccount(db, { email: "new@example.com", password: "short" }), { code: "VALIDATION_ERROR" });
    await assert.rejects(createAdminAccount(db, { email: "not-an-email", password: PASSWORD }), { code: "VALIDATION_ERROR" });
    assert.equal(await db.user.count(), 1);
    assert.deepEqual(await db.user.findUniqueOrThrow({ where: { id: existing.id } }), existing); // role not changed
  });

  it("the CLI refuses piped input (password never from a pipe or variable) before reading any configuration", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", path.join(BACKEND_ROOT, "scripts", "create-admin.ts"), "--email=a@example.com"], {
      cwd: BACKEND_ROOT,
      input: `${PASSWORD}\n${PASSWORD}\n`,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /REFUSED: run this in an interactive terminal/);
    assert.ok(!r.stdout.includes(PASSWORD) && !r.stderr.includes(PASSWORD));
  });
});
