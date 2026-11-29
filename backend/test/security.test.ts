/**
 * Security checks over the WHOLE route table (DECISIONS.md §16, security): every route registered in the app is
 * enumerated, so a new route without authentication or with the wrong role fails here.
 *   - public routes = an explicit allowlist; every other route answers 401 without, with a malformed, a foreign-
 *     secret, an expired or a deleted-user token
 *   - role matrix: each protected route has its allowed roles; the other roles get 403 before anything is read
 *   - security headers on every response (success, 401, 404, parse error)
 * Owner checks are tested per module; the routes that had no cross-user test are covered at the end of this file.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { DEFAULT_RELAY } from "../src/config/env.ts";
import { issueToken } from "../src/auth/jwt.ts";
import type { HistoryChain } from "../src/chain/history.ts";
import type { RelayNetwork } from "../src/chain/relay.ts";
import type { Db } from "../src/db/client.ts";
import { SECURITY_HEADERS } from "../src/http/security-headers.ts";
import { Interface } from "ethers";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { isSponsoredRole, SPONSORED_ROLES } from "../src/modules/relay/policy.ts";
import { faucetOffered } from "../../frontend/src/lib/relay-state.ts";
import { bearer, emptyTestDb, localEnv, startTestApi, TEST_JWT_SECRET, type TestApi } from "./helpers.ts";
import { makeUser, type TestUser } from "./review-helpers.ts";

type Role = "WORKER" | "EMPLOYER" | "ADMIN";
interface Route {
  method: string;
  path: string;
}

/** Every route of an Express 5 app (nested routers included). */
function routeTable(app: TestApi["app"]): Route[] {
  const out: Route[] = [];
  const walk = (stack: any[]) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods)) if (layer.route.methods[m]) out.push({ method: m.toUpperCase(), path: layer.route.path });
      } else if (layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  walk((app as any).router.stack);
  return out;
}

/** Routes anyone may call (reviewed list; a new public route must be added here on purpose). */
const PUBLIC = new Set(["GET /health", "GET /config", "POST /auth/signup", "POST /auth/login", "GET /ipfs/:cid"]);

/** Roles allowed on each protected route ("*" = any signed-in role; owner / party checks come after). */
const ROLES: Record<string, Role[] | "*"> = {
  "GET /auth/me": "*",
  "POST /wallet/nonce": "*",
  "POST /wallet/link": "*",
  "GET /files/:id": "*",
  // employer
  "GET /workplaces": ["EMPLOYER"],
  "POST /workplaces": ["EMPLOYER"],
  "GET /workplaces/:id": "*", // owner or admin (others: 404)
  "POST /workplaces/:id/submissions": ["EMPLOYER"],
  "POST /workplaces/:id/submissions/:sid/cancel": ["EMPLOYER"],
  "GET /employer/postings": ["EMPLOYER"],
  "POST /postings": ["EMPLOYER"],
  "POST /postings/:id/activate": ["EMPLOYER"],
  "POST /postings/:id/recover": ["EMPLOYER"],
  "GET /employer/unlinked-jobs": ["EMPLOYER"],
  "GET /postings/:id/applications": ["EMPLOYER"],
  "POST /postings/:id/hire-check": ["EMPLOYER"],
  // worker
  "GET /career-applications": ["WORKER"],
  "POST /career-applications": ["WORKER"],
  "POST /career-applications/:id/cancel": ["WORKER"],
  "GET /encryption-key": ["WORKER"],
  "PUT /encryption-key": ["WORKER"],
  "GET /credentials/issuances": ["WORKER"],
  "POST /credentials/issuances/:id/consent": ["WORKER"],
  "GET /credentials/revocations": ["WORKER"],
  "POST /credentials/revocations": ["WORKER"],
  "POST /credentials/revocations/:id/cancel": ["WORKER"],
  "POST /credentials/revocations/:id/reconcile": ["WORKER"],
  "POST /credentials/revocations/:id/submitted": ["WORKER"],
  "GET /postings/eligibility": ["WORKER"],
  "GET /postings/:id/eligibility": ["WORKER"],
  "POST /postings/:id/applications": ["WORKER"],
  "GET /applications": ["WORKER"],
  "GET /career/summary": ["WORKER"],
  // any signed-in role, then a party / owner / applicant check in the handler (reviewed 2026-11-28):
  //  postings: active postings are visible to every signed-in account, drafts only to their owner
  //  relay: the rule's role decides (admin: general limit 0, so only the 1/24 h faucet), lists are per user
  //  history: timeline / certificate = job parties (by wallet), worker history = self or applied-to employer,
  //  employer history = totals for everyone, recent jobs only for that employer
  "GET /postings": "*",
  "GET /postings/:id": "*",
  "POST /relay": "*",
  "GET /relay/limits": "*",
  "GET /relay/requests": "*",
  "GET /relay/requests/:id": "*",
  "POST /relay/requests/:id/retry": "*",
  "GET /jobs/:jobId/timeline": "*",
  "GET /jobs/:jobId/certificate.pdf": "*",
  "GET /workers/:id/history": "*",
  "GET /employers/:id/history": "*",
};

const concrete = (p: string) => p.replace(/:sid|:id|:jobId/g, "1").replace(":cid", "bafkreib");

describe("security: route table, roles, headers", () => {
  let db: Db;
  let api: TestApi;
  let users: Record<Role, TestUser>;
  let table: Route[];
  const call = async (r: Route, headers: Record<string, string> = {}) => {
    const res = await fetch(`${api.base}${concrete(r.path)}`, {
      method: r.method,
      headers: { ...(r.method === "GET" ? {} : { "content-type": "application/json" }), ...headers },
      body: r.method === "GET" ? undefined : "{}",
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, code: body?.error?.code as string | undefined, headers: res.headers };
  };

  before(async () => {
    db = await emptyTestDb();
    // relay and history are mounted with stubs: no request in this file gets past authentication / roles to them
    api = await startTestApi(db, { relay: { net: {} as RelayNetwork, limits: DEFAULT_RELAY }, history: {} as HistoryChain });
    users = {
      WORKER: await makeUser(db, "sec-worker@example.test", "WORKER"),
      EMPLOYER: await makeUser(db, "sec-employer@example.test", "EMPLOYER"),
      ADMIN: await makeUser(db, "sec-admin@example.test", "ADMIN"),
    };
    table = routeTable(api.app);
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
  });

  it("the route table is complete: every route is public on purpose, admin-only, or has a role entry", () => {
    assert.ok(table.length >= 65, `${table.length} routes`);
    const keys = table.map((r) => `${r.method} ${r.path}`);
    assert.equal(new Set(keys).size, keys.length, "duplicate route");
    const unknown = keys.filter((k) => !PUBLIC.has(k) && ROLES[k] === undefined && !k.split(" ")[1].startsWith("/admin/"));
    assert.deepEqual(unknown, [], "new routes need a reviewed entry in PUBLIC or ROLES");
    const stale = Object.keys(ROLES).filter((k) => !keys.includes(k));
    assert.deepEqual(stale, []);
  });

  it("every non-public route answers 401 without a valid token", async () => {
    const expired = issueToken(users.WORKER.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 60 }, Math.floor(Date.now() / 1000) - 7200).token;
    const foreign = issueToken(users.ADMIN.id, { secret: randomBytes(32).toString("hex"), expiresInSeconds: 3600 }, Math.floor(Date.now() / 1000) - 60).token;
    const ghost = await makeUser(db, "sec-ghost@example.test", "ADMIN");
    await db.user.delete({ where: { id: ghost.id } });
    const variants: [string, Record<string, string>][] = [
      ["none", {}],
      ["malformed", { authorization: "Bearer not-a-jwt" }],
      ["not bearer", { authorization: `Basic ${users.ADMIN.token}` }],
      ["foreign secret", bearer(foreign)],
      ["expired", bearer(expired)],
      ["deleted user", ghost.headers],
    ];
    for (const r of table) {
      const key = `${r.method} ${r.path}`;
      if (PUBLIC.has(key)) continue;
      for (const [label, headers] of variants) {
        const res = await call(r, headers);
        assert.equal(res.status, 401, `${key} (${label}) -> ${res.status} ${res.code}`);
      }
    }
  });

  it("role matrix: other roles get 403 on every protected route; admin routes refuse workers and employers", async () => {
    const wrong: string[] = [];
    for (const r of table) {
      const key = `${r.method} ${r.path}`;
      if (PUBLIC.has(key)) continue;
      const allowed: Role[] | "*" = r.path.startsWith("/admin/") ? ["ADMIN"] : ROLES[key];
      for (const role of ["WORKER", "EMPLOYER", "ADMIN"] as Role[]) {
        const res = await call(r, users[role].headers);
        const permitted = allowed === "*" || allowed.includes(role);
        const ok = permitted ? res.status !== 401 && !(res.status === 403 && res.code === "FORBIDDEN") : res.status === 403 && res.code === "FORBIDDEN";
        if (!ok) wrong.push(`${key} as ${role} -> ${res.status} ${res.code}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  it("owner checks without a dedicated test before: other users never reach someone else's rows", async () => {
    const [a, b] = [await makeUser(db, "sec-boss-a@example.test", "EMPLOYER"), await makeUser(db, "sec-boss-b@example.test", "EMPLOYER")];
    const workplace = await db.workplace.create({ data: { ownerId: a.id, businessNumber: "1234567891" } });
    // another employer cannot add a submission (and evidence) to A's workplace: refused before the upload is read
    const sub = await api.request("POST", `/workplaces/${workplace.id}/submissions`, {}, b.headers);
    assert.equal(sub.status, 404);
    assert.equal(await db.workplaceSubmission.count({ where: { workplaceId: workplace.id } }), 0);
    // A's draft posting (not activated) is invisible to another employer
    const draft = await db.jobPosting.create({
      data: { workplaceId: workplace.id, wage: "1", workStart: 1n, workEnd: 2n, termsJson: "{}", termsSalt: "0x", termsSchemaVersion: "1", title: "draft", workplaceName: "가상", workLocation: "가상", externalMonthsMin: 0, slotinCountMin: 0, qualificationCombine: "AND" },
    });
    assert.equal((await api.request("GET", `/postings/${draft.id}`, undefined, b.headers)).status, 404);
    assert.equal((await api.request("GET", `/postings/${draft.id}`, undefined, users.WORKER.headers)).status, 404);
    // nor recoverable by them (deposit recovery of another employer's draft)
    assert.equal((await api.request("POST", `/postings/${draft.id}/recover`, {}, b.headers)).status, 404);
    // per-user lists leave out other users' rows
    const [wa, wb] = [users.WORKER, await makeUser(db, "sec-worker-b@example.test", "WORKER")];
    const app = await db.careerApplication.create({ data: { workerId: wa.id, pendingWorkerId: wa.id } });
    await db.credentialIssuance.create({ data: { applicationId: app.id, workerId: wa.id, owner: wa.wallet!, baseVersion: 0, targetVersion: 1, jsonCid: "c1", pdfCid: "c2", jsonHash: "0x" + "00".repeat(32), deadline: 1n, activeWorkerId: wa.id } });
    await db.relayRequest.create({ data: { userId: wa.id, requestDigest: "0x" + "ab".repeat(32), signer: wa.wallet!, target: "MockToken", forwarderNonce: "0", deadline: 1n } });
    for (const [route, key] of [["/career-applications", "applications"], ["/credentials/issuances", "issuances"], ["/relay/requests", "requests"]] as const) {
      assert.equal((await api.request("GET", route, undefined, wa.headers)).body[key].length, 1, route);
      assert.equal((await api.request("GET", route, undefined, wb.headers)).body[key].length, 0, route);
    }
    // admin-only detail with personal data: refused for the other roles (also in the matrix above)
    for (const u of [wa, a]) assert.equal((await api.request("GET", `/admin/career-applications/${app.id}`, undefined, u.headers)).status, 403);
  });

  it("admin accounts are never gas-sponsored: a valid faucet request is refused before anything is recorded", async () => {
    const record = await loadDeploymentRecord(localEnv().deploymentFile);
    const faucet = (from: string) => ({
      request: { from, to: record.contracts.MockToken.address, value: "0", gas: "100000", deadline: String(Math.floor(Date.now() / 1000) + 300), data: new Interface(["function faucet()"]).encodeFunctionData("faucet", []), signature: "0x" + "11".repeat(65) },
    });
    const before = await db.relayRequest.count();
    const admin = await api.request("POST", "/relay", faucet(users.ADMIN.wallet!), users.ADMIN.headers);
    assert.equal(admin.status, 403);
    assert.equal(admin.body.error.code, "RELAY_NOT_ALLOWED");
    assert.match(admin.body.error.message, /Admin accounts are not gas-sponsored/);
    assert.equal(await db.relayRequest.count(), before);
    // the same request from a worker passes the role check (it stops later, at the chain read of this stub)
    const worker = await api.request("POST", "/relay", faucet(users.WORKER.wallet!), users.WORKER.headers);
    assert.notEqual(worker.body.error?.code, "RELAY_NOT_ALLOWED");
    assert.deepEqual(SPONSORED_ROLES, ["WORKER", "EMPLOYER"]);
    assert.equal(isSponsoredRole("ADMIN"), false);
    // the screens offer the faucet with the same rule
    assert.deepEqual((["WORKER", "EMPLOYER", "ADMIN"] as const).map(faucetOffered), [true, true, false]);
  });

  it("security headers on success, 401, 404 and parse-error responses; no x-powered-by", async () => {
    const responses = [
      await fetch(`${api.base}/config`),
      await fetch(`${api.base}/auth/me`),
      await fetch(`${api.base}/no-such-route`),
      await fetch(`${api.base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" }),
    ];
    assert.deepEqual(responses.map((r) => r.status), [200, 401, 404, 400]);
    for (const res of responses) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(name), value, `${res.url} ${name}`);
      assert.equal(res.headers.get("x-powered-by"), null);
      assert.equal(res.headers.get("access-control-allow-origin"), null, "no CORS: the frontend uses the same origin (proxy)");
    }
  });

  it("request body limit: JSON over 100 kB is refused", async () => {
    const res = await fetch(`${api.base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.c", password: "x".repeat(120_000) }) });
    assert.equal(res.status, 413);
  });
});
