import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import { issueToken, JWT_AUDIENCE, JWT_ISSUER } from "../src/auth/jwt.ts";
import { requireAuth, requireRole, requireWallet } from "../src/auth/middleware.ts";
import { WindowCounter } from "../src/auth/rate-limit.ts";
import { EnvError, loadEnv } from "../src/config/env.ts";
import type { Db } from "../src/db/client.ts";
import { errorHandler } from "../src/http/errors.ts";
import { bearer, emptyTestDb, localEnv, startTestApi, TEST_JWT_SECRET, type TestApi } from "./helpers.ts";

const PASSWORD = "correct horse battery"; // 21 characters
const signup = (api: TestApi, email: string, password = PASSWORD, role = "WORKER") =>
  api.request("POST", "/auth/signup", { email, password, role });
const login = (api: TestApi, email: string, password = PASSWORD, headers?: Record<string, string>) =>
  api.request("POST", "/auth/login", { email, password }, headers);

describe("auth: signup", () => {
  let db: Db;
  let api: TestApi;
  beforeEach(async () => {
    db = await emptyTestDb();
    api = await startTestApi(db);
  });
  afterEach(async () => {
    await api.close();
    await db.$disconnect();
  });

  it("creates a WORKER / EMPLOYER account with a normalised email, a bcrypt cost-12 hash and no token", async () => {
    const res = await signup(api, "  Alice@Example.COM ", PASSWORD, "WORKER");
    assert.equal(res.status, 201);
    assert.deepEqual(Object.keys(res.body), ["user"]); // no token: the user logs in separately
    assert.deepEqual(Object.keys(res.body.user).sort(), ["createdAt", "email", "id", "role", "walletAddress", "walletLinkedAt"]);
    assert.equal(res.body.user.email, "alice@example.com");
    assert.equal(res.body.user.role, "WORKER");
    assert.equal(res.body.user.walletAddress, null);
    const row = await db.user.findUniqueOrThrow({ where: { email: "alice@example.com" } });
    assert.match(row.passwordHash, /^\$2b\$12\$[./A-Za-z0-9]{53}$/);
    assert.ok(!row.passwordHash.includes(PASSWORD));
    assert.equal((await signup(api, "boss@example.com", PASSWORD, "EMPLOYER")).body.user.role, "EMPLOYER");
  });

  it("refuses duplicate emails regardless of case and spaces, also when sent concurrently", async () => {
    assert.equal((await signup(api, "dup@example.com")).status, 201);
    const again = await signup(api, " DUP@example.com");
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "EMAIL_TAKEN");

    const results = await Promise.all(Array.from({ length: 5 }, () => signup(api, "race@example.com")));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
    assert.equal(await db.user.count({ where: { email: "race@example.com" } }), 1);
  });

  it("public signup cannot create an ADMIN (or any other role)", async () => {
    for (const role of ["ADMIN", "admin", "Admin", undefined, "SUPERUSER"]) {
      const res = await api.request("POST", "/auth/signup", { email: `x-${role}@example.com`, password: PASSWORD, role });
      assert.equal(res.status, 400, String(role));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
    assert.equal(await db.user.count(), 0);
  });

  it("password: at least 15 characters, at most 72 UTF-8 bytes (multi-byte Korean counted in bytes), used as typed", async () => {
    const r14 = await signup(api, "a@example.com", "a".repeat(14));
    assert.equal(r14.status, 400);
    assert.ok(!JSON.stringify(r14.body).includes("a".repeat(14)), "the password is not echoed");
    assert.equal((await signup(api, "b@example.com", "a".repeat(15))).status, 201);
    assert.equal((await signup(api, "c@example.com", "a".repeat(72))).status, 201);
    assert.equal((await signup(api, "d@example.com", "a".repeat(73))).status, 400);
    // "가" is 3 bytes in UTF-8: 24 -> 72 bytes (ok), 25 -> 75 bytes (refused, not truncated)
    assert.equal((await signup(api, "e@example.com", "가".repeat(24))).status, 201);
    const r25 = await signup(api, "f@example.com", "가".repeat(25));
    assert.equal(r25.status, 400);
    assert.match(r25.body.error.message, /72 bytes/);
    // the minimum counts characters, not bytes: 14 Korean characters (42 bytes) are too short
    assert.equal((await signup(api, "g@example.com", "가".repeat(14))).status, 400);
    // no trim / no case change: leading and trailing spaces belong to the password
    assert.equal((await signup(api, "h@example.com", "  Mixed Case Pass  ")).status, 201);
    assert.equal((await login(api, "h@example.com", "  Mixed Case Pass  ")).status, 200);
    assert.equal((await login(api, "h@example.com", "Mixed Case Pass")).status, 401);
    assert.equal((await login(api, "h@example.com", "  mixed case pass  ")).status, 401);
  });
});

describe("auth: login and JWT", () => {
  let db: Db;
  let api: TestApi;
  beforeEach(async () => {
    db = await emptyTestDb();
    api = await startTestApi(db);
    await signup(api, "user@example.com");
  });
  afterEach(async () => {
    await api.close();
    await db.$disconnect();
  });

  it("issues an HS256 token with sub, iat, exp (2 h), iss and aud; /auth/me answers without the hash", async () => {
    const res = await login(api, " USER@example.com ");
    assert.equal(res.status, 200);
    assert.equal(res.body.tokenType, "Bearer");
    assert.ok(!JSON.stringify(res.body).includes("$2b$"));
    const decoded = jwt.decode(res.body.token, { complete: true })!;
    assert.deepEqual(decoded.header, { alg: "HS256", typ: "JWT" });
    const claims = decoded.payload as jwt.JwtPayload;
    assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "iat", "iss", "sub"]);
    assert.equal(claims.sub, String(res.body.user.id));
    assert.equal(claims.iss, JWT_ISSUER);
    assert.equal(claims.aud, JWT_AUDIENCE);
    assert.equal(claims.iat, Math.floor(api.clock.now / 1000)); // server time
    assert.equal(claims.exp! - claims.iat!, 7200);
    assert.equal(res.body.expiresAt, claims.exp);

    const me = await api.request("GET", "/auth/me", undefined, bearer(res.body.token));
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "user@example.com");
    assert.ok(!("passwordHash" in me.body.user));
  });

  it("unknown email and wrong password get the same 401; the unknown email still runs a bcrypt comparison", async () => {
    const time = async (f: () => Promise<unknown>) => {
      const t = performance.now();
      const r = await f();
      return { r: r as Awaited<ReturnType<typeof login>>, ms: performance.now() - t };
    };
    await login(api, "nobody@example.com"); // warm the dummy hash
    const wrong = await time(() => login(api, "user@example.com", "wrong password 123"));
    const unknown = await time(() => login(api, "nobody@example.com"));
    assert.equal(wrong.r.status, 401);
    assert.equal(unknown.r.status, 401);
    assert.deepEqual(wrong.r.body, unknown.r.body);
    assert.deepEqual(unknown.r.body, { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    // both include one cost-12 bcrypt comparison (tens to hundreds of ms); no fast path for unknown emails
    assert.ok(unknown.ms > wrong.ms * 0.5, `unknown ${unknown.ms.toFixed(0)} ms vs wrong ${wrong.ms.toFixed(0)} ms`);
  });

  it("bcrypt's 72-byte truncation cannot be used: a longer password with the same first 72 bytes fails", async () => {
    const p72 = "b".repeat(72);
    assert.equal((await signup(api, "long@example.com", p72)).status, 201);
    assert.equal((await login(api, "long@example.com", p72)).status, 200);
    assert.equal((await login(api, "long@example.com", `${p72}zzz`)).status, 401);
  });

  it("expired tokens are refused (server time); a token is valid until then", async () => {
    const { token } = (await login(api, "user@example.com")).body;
    api.clock.now += 7199 * 1000;
    assert.equal((await api.request("GET", "/auth/me", undefined, bearer(token))).status, 200);
    api.clock.now += 1000;
    const expired = await api.request("GET", "/auth/me", undefined, bearer(token));
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error.code, "UNAUTHENTICATED");
  });

  it("refuses tampered, foreign, wrongly addressed or incomplete tokens and deleted users", async () => {
    const res = await login(api, "user@example.com");
    const { token } = res.body;
    const sub = String(res.body.user.id);
    const iat = Math.floor(api.clock.now / 1000);
    const exp = iat + 3600;
    const sign = (payload: object, opts: jwt.SignOptions = {}, secret = TEST_JWT_SECRET) =>
      jwt.sign(payload, secret, { algorithm: "HS256", ...opts });
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const [h, p, s] = token.split(".");
    const cases: [string, string][] = [
      ["tampered signature", `${h}.${p}.${s.slice(0, -2)}${s.endsWith("AA") ? "BB" : "AA"}`],
      ["tampered payload", `${h}.${b64({ ...(jwt.decode(token) as object), sub: "999" })}.${s}`],
      ["alg none", `${b64({ alg: "none", typ: "JWT" })}.${p}.`],
      ["other algorithm (HS512, same secret)", sign({ sub, iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE }, { algorithm: "HS512" })],
      ["other secret", sign({ sub, iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE }, {}, "x".repeat(40))],
      ["issuer mismatch", sign({ sub, iat, exp, iss: "someone-else", aud: JWT_AUDIENCE })],
      ["audience mismatch", sign({ sub, iat, exp, iss: JWT_ISSUER, aud: "other-api" })],
      ["missing sub", sign({ iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE })],
      ["missing exp", sign({ sub, iat, iss: JWT_ISSUER, aud: JWT_AUDIENCE })],
      ["missing iat", sign({ sub, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE }, { noTimestamp: true })],
      ["missing iss", sign({ sub, iat, exp, aud: JWT_AUDIENCE })],
      ["missing aud", sign({ sub, iat, exp, iss: JWT_ISSUER })],
      ["non-numeric sub", sign({ sub: "admin", iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE })],
      ["numeric (not string) sub", sign({ sub: Number(sub), iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE })],
      ["issued in the future", sign({ sub, iat: iat + 600, exp: exp + 600, iss: JWT_ISSUER, aud: JWT_AUDIENCE })],
    ];
    for (const [label, bad] of cases) {
      const r = await api.request("GET", "/auth/me", undefined, bearer(bad));
      assert.equal(r.status, 401, label);
    }
    assert.equal((await api.request("GET", "/auth/me")).status, 401, "no header");
    assert.equal((await api.request("GET", "/auth/me", undefined, { authorization: `Basic ${token}` })).status, 401, "other scheme");
    assert.equal((await api.request("GET", "/auth/me", undefined, { authorization: token })).status, 401, "no scheme");

    assert.equal((await api.request("GET", "/auth/me", undefined, bearer(token))).status, 200);
    await db.user.delete({ where: { id: Number(sub) } });
    assert.equal((await api.request("GET", "/auth/me", undefined, bearer(token))).status, 401, "deleted user");
  });
});

describe("auth: role and wallet guards", () => {
  let db: Db;
  let base: string;
  let close: () => Promise<void>;
  const now = () => Date.now();
  beforeEach(async () => {
    db = await emptyTestDb();
    const deps = { db, jwtSecret: TEST_JWT_SECRET, now };
    const app = express();
    app.get("/admin-only", requireAuth(deps), requireRole("ADMIN"), (_q, r) => void r.json({ ok: true }));
    app.get("/employer-or-admin", requireAuth(deps), requireRole("EMPLOYER", "ADMIN"), (_q, r) => void r.json({ ok: true }));
    app.get("/wallet-only", requireAuth(deps), requireWallet(), (_q, r) => void r.json({ ok: true }));
    app.use(errorHandler(() => {}));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = () => new Promise((r) => server.close(() => r()));
  });
  afterEach(async () => {
    await close();
    await db.$disconnect();
  });
  const get = async (path: string, token?: string) => {
    const res = await fetch(`${base}${path}`, { headers: token ? bearer(token) : {} });
    return { status: res.status, code: res.status === 200 ? null : ((await res.json()) as { error: { code: string } }).error.code };
  };
  const tokenFor = (id: number) => issueToken(id, { secret: TEST_JWT_SECRET, expiresInSeconds: 3600 }, Math.floor(now() / 1000)).token;

  it("401 without a valid token, 403 for the wrong role, 200 for the right one (role read from the DB per request)", async () => {
    const worker = await db.user.create({ data: { email: "w@example.com", passwordHash: "x", role: "WORKER" } });
    const employer = await db.user.create({ data: { email: "e@example.com", passwordHash: "x", role: "EMPLOYER" } });
    // ADMIN accounts are not created by signup: created directly in the test database here
    const admin = await db.user.create({ data: { email: "a@example.com", passwordHash: "x", role: "ADMIN" } });

    assert.deepEqual(await get("/admin-only"), { status: 401, code: "UNAUTHENTICATED" });
    assert.deepEqual(await get("/admin-only", tokenFor(worker.id)), { status: 403, code: "FORBIDDEN" });
    assert.deepEqual(await get("/admin-only", tokenFor(employer.id)), { status: 403, code: "FORBIDDEN" });
    assert.deepEqual(await get("/admin-only", tokenFor(admin.id)), { status: 200, code: null });
    assert.deepEqual(await get("/employer-or-admin", tokenFor(employer.id)), { status: 200, code: null });
    assert.deepEqual(await get("/employer-or-admin", tokenFor(worker.id)), { status: 403, code: "FORBIDDEN" });

    // the same token reflects the current DB role (no role inside the token)
    const workerToken = tokenFor(worker.id);
    await db.user.update({ where: { id: worker.id }, data: { role: "ADMIN" } });
    assert.equal((await get("/admin-only", workerToken)).status, 200);
  });

  it("requireWallet: 403 until a wallet is linked (current DB state)", async () => {
    const user = await db.user.create({ data: { email: "w@example.com", passwordHash: "x", role: "WORKER" } });
    const token = tokenFor(user.id);
    assert.deepEqual(await get("/wallet-only", token), { status: 403, code: "WALLET_REQUIRED" });
    await db.user.update({ where: { id: user.id }, data: { walletAddress: "0x1111111111111111111111111111111111111111", walletLinkedAt: new Date() } });
    assert.deepEqual(await get("/wallet-only", token), { status: 200, code: null });
  });
});

describe("auth: in-memory rate limits", () => {
  let db: Db;
  let api: TestApi;
  afterEach(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  it("defaults: 10 failed logins per email and 50 login requests per IP in 15 minutes", () => {
    const { rateLimit } = localEnv().auth;
    assert.equal(rateLimit.windowSeconds, 900);
    assert.equal(rateLimit.loginEmailFailures, 10);
    assert.equal(rateLimit.loginIp, 50);
  });

  it("per email: after 10 failures even the right password gets 429 until the window ends; other emails unaffected", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db); // default limits; the IP limit (50) is not reached here
    await signup(api, "victim@example.com");
    await signup(api, "other@example.com");
    for (let i = 0; i < 10; i++) assert.equal((await login(api, "victim@example.com", "wrong password 123")).status, 401);
    const blocked = await login(api, " VICTIM@example.com");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "RATE_LIMITED");
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    assert.equal((await login(api, "other@example.com")).status, 200);
    api.clock.now += 900 * 1000; // window over: limit released
    assert.equal((await login(api, "victim@example.com")).status, 200);
  });

  it("per IP: counts all login requests; X-Forwarded-For does not change the key; released after the window", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ LOGIN_IP_LIMIT: "4" }) });
    await signup(api, "user@example.com");
    for (let i = 0; i < 3; i++) {
      assert.equal((await login(api, `nobody${i}@example.com`, PASSWORD, { "x-forwarded-for": `10.0.0.${i}` })).status, 401);
    }
    assert.equal((await login(api, "user@example.com")).status, 200); // 4th request: still allowed
    const blocked = await login(api, "user@example.com", PASSWORD, { "x-forwarded-for": "203.0.113.9" });
    assert.equal(blocked.status, 429);
    api.clock.now += 900 * 1000;
    assert.equal((await login(api, "user@example.com")).status, 200);
  });

  it("concurrent failed logins cannot exceed the email limit (check and count are one step)", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ LOGIN_IP_LIMIT: "1000" }) });
    await signup(api, "victim@example.com");
    const results = await Promise.all(Array.from({ length: 25 }, () => login(api, "victim@example.com", "wrong password 123")));
    const count = (s: number) => results.filter((r) => r.status === s).length;
    assert.equal(count(401), 10, `401 x${count(401)}, 429 x${count(429)}`);
    assert.equal(count(429), 15);
    assert.equal((await login(api, "victim@example.com")).status, 429); // right password: still limited
  });

  it("successful logins do not use up the email limit; failures are still counted", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ LOGIN_EMAIL_FAILURE_LIMIT: "3", LOGIN_IP_LIMIT: "1000" }) });
    await signup(api, "user@example.com");
    for (let i = 0; i < 5; i++) assert.equal((await login(api, "user@example.com")).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await login(api, "user@example.com", "wrong password 123")).status, 401);
    assert.equal((await login(api, "user@example.com")).status, 429);
  });

  it("the two limits are independent: the email limit applies even while the IP is under its limit", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ LOGIN_EMAIL_FAILURE_LIMIT: "2", LOGIN_IP_LIMIT: "100" }) });
    await signup(api, "user@example.com");
    await login(api, "user@example.com", "wrong password 123");
    await login(api, "user@example.com", "wrong password 123");
    assert.equal((await login(api, "user@example.com")).status, 429);
  });

  it("signup requests have a basic per-IP limit (invalid requests count too)", async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { env: localEnv({ SIGNUP_IP_LIMIT: "2" }) });
    assert.equal((await signup(api, "a@example.com")).status, 201);
    assert.equal((await signup(api, "b@example.com", "short")).status, 400); // counted too
    assert.equal((await signup(api, "c@example.com")).status, 429);
    api.clock.now += 900 * 1000;
    assert.equal((await signup(api, "c@example.com")).status, 201);
  });

  it("expired windows are swept, so the counters do not grow without bound", () => {
    let t = 0;
    const counter = new WindowCounter(3, 1000, () => t);
    for (let i = 0; i < 100; i++) counter.record(`k${i}`);
    assert.equal(counter.size, 100);
    t = 1000;
    counter.record("fresh");
    assert.equal(counter.size, 1);
    assert.equal(counter.hit("fresh"), 0);
    assert.equal(counter.hit("fresh"), 0);
    assert.equal(counter.hit("fresh"), 1); // 4th event in the window
  });

  it("acquire() counts at once; release() takes back only its own event and never touches a later window", () => {
    let t = 0;
    const counter = new WindowCounter(2, 1000, () => t);
    const first = counter.acquire("k");
    const second = counter.acquire("k");
    assert.equal(counter.acquire("k").wait, 1); // both slots taken while the first two are in progress
    first.release();
    first.release(); // a second release has no effect
    assert.equal(counter.blockedFor("k"), 0);
    t = 1000; // window over; a new window starts
    const next = counter.acquire("k");
    assert.equal(next.wait, 0);
    second.release(); // from the old window: must not free a slot of the new one
    assert.equal(counter.acquire("k").wait, 0);
    assert.equal(counter.acquire("k").wait, 1);
  });
});

describe("auth: configuration", () => {
  const base: Record<string, string | undefined> = {
    CHAIN_NETWORK: "localhost",
    RPC_URL: "http://127.0.0.1:8545",
    DEPLOYMENT_FILE: "x.json",
    DATABASE_URL: "file:./data/local.db",
    RELAYER_ACCOUNT_INDEX: "19",
    APP_ORIGIN: "http://localhost:5173",
  };
  const problems = (src: Record<string, string | undefined>) => {
    try {
      loadEnv(src);
    } catch (e) {
      assert.ok(e instanceof EnvError);
      return e.problems.join("\n");
    }
    assert.fail("expected EnvError");
  };

  it("requires a JWT secret of at least 32 bytes (no default) and never echoes it", () => {
    assert.match(problems(base), /JWT_SECRET/);
    const short = "s3cr3t-value-that-is-too-short";
    const p = problems({ ...base, JWT_SECRET: short });
    assert.match(p, /JWT_SECRET: must be a random secret of at least 32 bytes/);
    assert.ok(!p.includes(short));
    const env = loadEnv({ ...base, JWT_SECRET: TEST_JWT_SECRET });
    assert.equal(env.auth.jwtExpiresInSeconds, 7200);
    assert.equal(env.auth.walletNonceTtlSeconds, 300);
  });

  it("validates APP_ORIGIN (origin only) and JWT_EXPIRES_IN", () => {
    const ok = { ...base, JWT_SECRET: TEST_JWT_SECRET };
    assert.match(problems({ ...ok, APP_ORIGIN: undefined }), /APP_ORIGIN/);
    for (const origin of ["http://localhost:5173/", "http://localhost:5173/app", "localhost:5173", "ftp://x.example", "http://x.example?a=1"]) {
      assert.match(problems({ ...ok, APP_ORIGIN: origin }), /APP_ORIGIN/, origin);
    }
    assert.equal(loadEnv({ ...ok, APP_ORIGIN: "https://slotin.example" }).auth.appOrigin, "https://slotin.example");
    for (const d of ["0h", "2", "2 h", "-1h", "1w"]) assert.match(problems({ ...ok, JWT_EXPIRES_IN: d }), /JWT_EXPIRES_IN/, d);
    assert.equal(loadEnv({ ...ok, JWT_EXPIRES_IN: "90m" }).auth.jwtExpiresInSeconds, 5400);
  });
});

