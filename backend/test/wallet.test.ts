import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { Contract, type HDNodeWallet, type JsonRpcProvider, Wallet, ZeroAddress } from "ethers";
import { SiweMessage } from "siwe";
import { issueToken } from "../src/auth/jwt.ts";
import { type DeploymentRecord, loadDeploymentRecord } from "../src/chain/deployment.ts";
import { PUBLIC_HARDHAT_ADDRESSES } from "../src/config/env.ts";
import type { Db } from "../src/db/client.ts";
import { buildLinkMessage } from "../src/wallet/link-message.ts";
import { bearer, emptyTestDb, localEnv, requireLocalNode, startTestApi, TEST_APP_ORIGIN, TEST_JWT_SECRET, type TestApi } from "./helpers.ts";

// test wallets are generated at run time; no private key is written anywhere
const randomWallet = () => Wallet.createRandom();
const RELAYER = PUBLIC_HARDHAT_ADDRESSES[19];
const statusesOf = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

interface Account {
  id: number;
  token: string;
}

describe("wallet linking (ERC-4361 / EIP-191, EOA only)", () => {
  let db: Db;
  let api: TestApi;
  let record: DeploymentRecord;

  before(async () => {
    record = await loadDeploymentRecord(localEnv().deploymentFile);
  });
  beforeEach(async () => {
    db = await emptyTestDb();
    api = await startTestApi(db, { record });
  });
  afterEach(async () => {
    await api.close();
    await db.$disconnect();
  });

  /** Account created directly in the test DB with a token for it (signup / login are tested elsewhere). */
  const account = async (email: string, role: "WORKER" | "EMPLOYER" | "ADMIN" = "WORKER"): Promise<Account> => {
    const user = await db.user.create({ data: { email, passwordHash: "x", role } });
    const { token } = issueToken(user.id, { secret: TEST_JWT_SECRET, expiresInSeconds: 7200 }, Math.floor(api.clock.now / 1000));
    return { id: user.id, token };
  };
  const requestNonce = (a: Account, address: string, headers: Record<string, string> = {}) =>
    api.request("POST", "/wallet/nonce", { address }, { ...bearer(a.token), ...headers });
  const link = (a: Account, nonce: string, signature: string) => api.request("POST", "/wallet/link", { nonce, signature }, bearer(a.token));
  /** nonce + personal_sign of the issued message + link */
  const linkWallet = async (a: Account, w: HDNodeWallet = randomWallet()) => {
    const issued = (await requestNonce(a, w.address)).body;
    return link(a, issued.nonce, await w.signMessage(issued.message));
  };
  const nonceRow = (nonce: string) => db.walletNonce.findUniqueOrThrow({ where: { nonce } });
  /** A nonce row as the server would store it (to set up states a single request cannot create). */
  const insertNonce = async (userId: number, address: string) => {
    const nonce = randomBytes(16).toString("hex");
    const issuedAt = new Date(api.clock.now);
    const expiresAt = new Date(api.clock.now + 300_000);
    const message = buildLinkMessage({ appOrigin: TEST_APP_ORIGIN, chainId: record.chainId, userId, address, nonce, issuedAt, expiresAt });
    await db.walletNonce.create({ data: { userId, address, message, nonce, expiresAt } });
    return { nonce, message };
  };

  describe("POST /wallet/nonce", () => {
    it("issues a 128-bit nonce and a standard ERC-4361 message built from server settings (no email)", async () => {
      const a = await account("alice@example.com");
      const w = randomWallet();
      const res = await requestNonce(a, w.address.toLowerCase(), { origin: "https://evil.example", host: "evil.example" });
      assert.equal(res.status, 201);
      const { address, nonce, message, issuedAt, expiresAt } = res.body;
      assert.equal(address, w.address); // checksum form
      assert.match(nonce, /^[0-9a-f]{32}$/); // 16 random bytes, alphanumeric (ERC-4361: >= 8 alphanumerics)
      assert.equal(Date.parse(expiresAt) - Date.parse(issuedAt), 300_000);
      assert.equal(issuedAt, new Date(api.clock.now).toISOString()); // server time
      assert.equal(
        message,
        [
          "http://localhost:5173 wants you to sign in with your Ethereum account:",
          w.address,
          "",
          `Link this wallet to SlotIn account #${a.id}.`,
          "",
          "URI: http://localhost:5173",
          "Version: 1",
          `Chain ID: ${record.chainId}`,
          `Nonce: ${nonce}`,
          `Issued At: ${issuedAt}`,
          `Expiration Time: ${expiresAt}`,
        ].join("\n"),
      );
      assert.ok(!message.includes("alice") && !message.includes("evil"), "no email; request Origin/Host ignored");
      // independent parse with the reference parser
      const parsed = new SiweMessage(message);
      assert.equal(parsed.domain, "localhost:5173");
      assert.equal(parsed.chainId, 31337);
      const row = await nonceRow(nonce);
      assert.deepEqual([row.userId, row.address, row.message, row.usedAt], [a.id, w.address, message, null]);
      assert.equal(row.expiresAt.toISOString(), expiresAt);
    });

    it("refuses malformed addresses, the zero address and the relayer address", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const badChecksum = w.address.slice(0, 2) + [...w.address.slice(2)].map((c) => (/[a-f]/.test(c) ? c.toUpperCase() : /[A-F]/.test(c) ? c.toLowerCase() : c)).join("");
      for (const bad of ["0x1234", "not an address", w.address.slice(2), badChecksum]) {
        const r = await requestNonce(a, bad);
        assert.equal(r.status, 400, bad);
        assert.equal(r.body.error.code, "VALIDATION_ERROR");
      }
      for (const blocked of [ZeroAddress, RELAYER, RELAYER.toLowerCase()]) {
        const r = await requestNonce(a, blocked);
        assert.equal(r.status, 400, blocked);
        assert.equal(r.body.error.code, "ADDRESS_NOT_ALLOWED");
      }
      assert.equal(await db.walletNonce.count(), 0);
    });

    it("requires login; a new nonce invalidates the user's earlier unused nonce (not other users')", async () => {
      assert.equal((await api.request("POST", "/wallet/nonce", { address: randomWallet().address })).status, 401);
      const a = await account("a@example.com");
      const b = await account("b@example.com");
      const w = randomWallet();
      const first = (await requestNonce(a, w.address)).body;
      const others = (await requestNonce(b, randomWallet().address)).body;
      const second = (await requestNonce(a, w.address)).body;
      assert.notEqual((await nonceRow(first.nonce)).usedAt, null);
      assert.equal((await nonceRow(others.nonce)).usedAt, null);
      const stale = await link(a, first.nonce, await w.signMessage(first.message));
      assert.equal(stale.status, 400);
      assert.equal(stale.body.error.code, "INVALID_NONCE");
      assert.equal((await link(a, second.nonce, await w.signMessage(second.message))).status, 200);
    });

    it("concurrent nonce requests of one account leave exactly one unused nonce", async () => {
      const a = await account("a@example.com");
      const results = await Promise.all(Array.from({ length: 10 }, () => requestNonce(a, randomWallet().address)));
      assert.ok(results.every((r) => r.status === 201));
      assert.equal(await db.walletNonce.count({ where: { userId: a.id } }), 10);
      assert.equal(await db.walletNonce.count({ where: { userId: a.id, usedAt: null } }), 1);
    });

    it("has a basic per-user limit", async () => {
      await api.close();
      api = await startTestApi(db, { record, env: localEnv({ WALLET_NONCE_USER_LIMIT: "2" }) });
      const a = await account("a@example.com");
      const b = await account("b@example.com");
      assert.equal((await requestNonce(a, randomWallet().address)).status, 201);
      assert.equal((await requestNonce(a, randomWallet().address)).status, 201);
      assert.equal((await requestNonce(a, randomWallet().address)).status, 429);
      assert.equal((await requestNonce(b, randomWallet().address)).status, 201);
      api.clock.now += 900 * 1000;
      assert.equal((await requestNonce(a, randomWallet().address)).status, 201);
    });
  });

  describe("POST /wallet/link", () => {
    it("links the signing EOA once: checksum address, link time, nonce used; then no change", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address.toLowerCase())).body;
      const res = await link(a, issued.nonce, await w.signMessage(issued.message));
      assert.equal(res.status, 200);
      assert.equal(res.body.user.walletAddress, w.address);
      assert.equal(res.body.user.walletLinkedAt, new Date(api.clock.now).toISOString());
      assert.ok(!("passwordHash" in res.body.user));
      assert.notEqual((await nonceRow(issued.nonce)).usedAt, null);
      assert.equal((await api.request("GET", "/auth/me", undefined, bearer(a.token))).body.user.walletAddress, w.address);

      // no change / relink: a linked account cannot get a nonce, and a leftover nonce cannot link
      const again = await requestNonce(a, randomWallet().address);
      assert.equal(again.status, 409);
      assert.equal(again.body.error.code, "WALLET_ALREADY_LINKED");
      const other = randomWallet();
      const leftover = await insertNonce(a.id, other.address);
      const relink = await link(a, leftover.nonce, await other.signMessage(leftover.message));
      assert.equal(relink.status, 409);
      assert.equal(relink.body.error.code, "WALLET_ALREADY_LINKED");
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, w.address);
    });

    it("refuses a signature by another key than the requested address; the nonce is used up anyway", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address)).body;
      const wrong = await link(a, issued.nonce, await randomWallet().signMessage(issued.message));
      assert.equal(wrong.status, 400);
      assert.equal(wrong.body.error.code, "INVALID_SIGNATURE");
      assert.notEqual((await nonceRow(issued.nonce)).usedAt, null, "consumed despite the failed check (not rolled back)");
      const retry = await link(a, issued.nonce, await w.signMessage(issued.message));
      assert.equal(retry.body.error.code, "INVALID_NONCE");
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, null);
    });

    it("refuses signatures over a modified message (other domain, URI, chain id, nonce, statement, address)", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const edits: [string, (m: string, nonce: string) => string][] = [
        ["domain", (m) => m.replace("http://localhost:5173 wants", "http://evil.example wants")],
        ["URI", (m) => m.replace("URI: http://localhost:5173", "URI: http://evil.example")],
        ["chain id", (m) => m.replace(`Chain ID: ${record.chainId}`, "Chain ID: 1")],
        ["nonce", (m, n) => m.replace(`Nonce: ${n}`, `Nonce: ${"0".repeat(32)}`)],
        ["statement", (m) => m.replace("Link this wallet", "Link this other wallet")],
        ["expiry", (m) => m.replace(/Expiration Time: .*/, "Expiration Time: 2999-01-01T00:00:00.000Z")],
        ["extra line", (m) => `${m}\nResources:\n- https://evil.example`],
      ];
      for (const [label, edit] of edits) {
        const issued = (await requestNonce(a, w.address)).body;
        const res = await link(a, issued.nonce, await w.signMessage(edit(issued.message, issued.nonce)));
        assert.equal(res.status, 400, label);
        assert.equal(res.body.error.code, "INVALID_SIGNATURE", label);
        assert.notEqual((await nonceRow(issued.nonce)).usedAt, null, label);
      }
      // a full standard message for another domain / URI / chain id with the right nonce and signer
      for (const [label, over] of [
        ["domain", { domain: "evil.example" }],
        ["URI", { uri: "http://evil.example" }],
        ["chain id", { chainId: 11155111 }],
      ] as const) {
        const issued = (await requestNonce(a, w.address)).body;
        const p = new SiweMessage(issued.message);
        const forged = new SiweMessage({ ...p, ...over }).prepareMessage();
        assert.notEqual(forged, issued.message);
        const res = await link(a, issued.nonce, await w.signMessage(forged));
        assert.equal(res.body.error.code, "INVALID_SIGNATURE", label);
      }
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, null);
    });

    it("verifies only against the server's own settings: a message issued for another origin or chain is refused", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address)).body;
      const sig = await w.signMessage(issued.message);
      const otherOrigin = await startTestApi(db, { record, env: localEnv({ APP_ORIGIN: "http://localhost:3000" }) });
      try {
        const r = await otherOrigin.request("POST", "/wallet/link", { nonce: issued.nonce, signature: sig }, bearer(a.token));
        assert.equal(r.body.error.code, "INVALID_SIGNATURE");
      } finally {
        await otherOrigin.close();
      }
      const issued2 = (await requestNonce(a, w.address)).body;
      const otherChain = await startTestApi(db, { record: { ...record, chainId: 11155111 } });
      try {
        const r = await otherChain.request("POST", "/wallet/link", { nonce: issued2.nonce, signature: await w.signMessage(issued2.message) }, bearer(a.token));
        assert.equal(r.body.error.code, "INVALID_SIGNATURE");
      } finally {
        await otherChain.close();
      }
    });

    it("refuses expired nonces (server time) and malformed signatures (nonce consumed)", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address)).body;
      const sig = await w.signMessage(issued.message);
      api.clock.now += 300_000; // expiresAt reached
      const expired = await link(a, issued.nonce, sig);
      assert.equal(expired.status, 400);
      assert.equal(expired.body.error.code, "INVALID_NONCE");

      const fresh = (await requestNonce(a, w.address)).body;
      const malformed = await link(a, fresh.nonce, "0x1234");
      assert.equal(malformed.status, 400);
      assert.notEqual((await nonceRow(fresh.nonce)).usedAt, null);
      const badSig = (await requestNonce(a, w.address)).body;
      assert.equal((await link(a, badSig.nonce, `0x${"00".repeat(65)}`)).body.error.code, "INVALID_SIGNATURE");

      api.clock.now += 1;
      const inTime = (await requestNonce(a, w.address)).body;
      api.clock.now += 299_999;
      assert.equal((await link(a, inTime.nonce, await w.signMessage(inTime.message))).status, 200);
    });

    it("another user cannot use, consume or invalidate someone else's nonce", async () => {
      const a = await account("a@example.com");
      const b = await account("b@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address)).body;
      const sig = await w.signMessage(issued.message);
      const stolen = await link(b, issued.nonce, sig);
      assert.equal(stolen.status, 400);
      assert.equal(stolen.body.error.code, "INVALID_NONCE");
      assert.equal((await nonceRow(issued.nonce)).usedAt, null, "still unused");
      await requestNonce(b, randomWallet().address); // b's issuance invalidates only b's nonces
      assert.equal((await nonceRow(issued.nonce)).usedAt, null);
      assert.equal((await link(a, issued.nonce, sig)).status, 200);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: b.id } })).walletAddress, null);
    });

    it("refuses the relayer address even with its valid signature (signed by the unlocked node account)", async () => {
      const provider = await requireLocalNode();
      try {
        const a = await account("a@example.com");
        const { nonce, message } = await insertNonce(a.id, RELAYER); // issuance already refuses it
        const sig: string = await provider.send("personal_sign", [`0x${Buffer.from(message).toString("hex")}`, RELAYER.toLowerCase()]);
        const res = await link(a, nonce, sig);
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, "ADDRESS_NOT_ALLOWED");
        assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, null);
      } finally {
        provider.destroy();
      }
    });

    it("one wallet per account: address case variants cannot link the same wallet twice", async () => {
      const a = await account("a@example.com");
      const b = await account("b@example.com");
      const w = randomWallet();
      const first = (await requestNonce(a, w.address.toLowerCase())).body;
      assert.equal((await link(a, first.nonce, await w.signMessage(first.message))).status, 200);
      const upper = `0x${w.address.slice(2).toUpperCase()}`;
      const issued = (await requestNonce(b, upper)).body;
      assert.equal(issued.address, w.address); // normalised to the same checksum form
      const res = await link(b, issued.nonce, await w.signMessage(issued.message));
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "WALLET_TAKEN");
      assert.equal(await db.user.count({ where: { walletAddress: { not: null } } }), 1);
    });
  });

  describe("races", () => {
    it("the same nonce sent concurrently links once", async () => {
      const a = await account("a@example.com");
      const w = randomWallet();
      const issued = (await requestNonce(a, w.address)).body;
      const sig = await w.signMessage(issued.message);
      const results = await Promise.all(Array.from({ length: 6 }, () => link(a, issued.nonce, sig)));
      assert.deepEqual(statusesOf(results), [200, 400, 400, 400, 400, 400]);
      assert.ok(results.filter((r) => r.status === 400).every((r) => r.body.error.code === "INVALID_NONCE"));
    });

    it("re-issuing a nonce while linking with the previous one: never both, state stays consistent", async () => {
      for (let i = 0; i < 6; i++) {
        const a = await account(`race${i}@example.com`);
        const w = randomWallet();
        const issued = (await requestNonce(a, w.address)).body;
        const sig = await w.signMessage(issued.message);
        const [linked, reissued] = await Promise.all([link(a, issued.nonce, sig), requestNonce(a, randomWallet().address)]);
        const user = await db.user.findUniqueOrThrow({ where: { id: a.id } });
        if (linked.status === 200) {
          assert.equal(user.walletAddress, w.address);
          assert.ok([201, 409].includes(reissued.status)); // issued before the link committed, or refused after
          if (reissued.status === 201) {
            const late = await link(a, reissued.body.nonce, await randomWallet().signMessage(reissued.body.message));
            assert.ok([400, 409].includes(late.status));
            assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, w.address);
          }
        } else {
          assert.equal(linked.body.error.code, "INVALID_NONCE"); // the re-issue invalidated it first
          assert.equal(reissued.status, 201);
          assert.equal(user.walletAddress, null);
        }
        assert.ok((await db.walletNonce.count({ where: { userId: a.id, usedAt: null } })) <= 1);
      }
    });

    it("one account linking two different wallets concurrently: exactly one wins", async () => {
      const a = await account("a@example.com");
      const w1 = randomWallet();
      const w2 = randomWallet();
      // two outstanding nonces cannot come from the API (issuance invalidates); inserted to force the race
      const n1 = await insertNonce(a.id, w1.address);
      const n2 = await insertNonce(a.id, w2.address);
      const results = await Promise.all([link(a, n1.nonce, await w1.signMessage(n1.message)), link(a, n2.nonce, await w2.signMessage(n2.message))]);
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      // the loser either finds the account linked (409) or its nonce already invalidated by the winner (400)
      const loser = results.find((r) => r.status !== 200)!;
      assert.ok(
        (loser.status === 409 && loser.body.error.code === "WALLET_ALREADY_LINKED") ||
          (loser.status === 400 && loser.body.error.code === "INVALID_NONCE"),
        JSON.stringify(loser.body),
      );
      assert.equal(await db.walletNonce.count({ where: { userId: a.id, usedAt: null } }), 0);
      const winner = results.find((r) => r.status === 200)!.body.user.walletAddress;
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.id } })).walletAddress, winner);
    });

    it("one wallet linked by several accounts concurrently: exactly one wins", async () => {
      const w = randomWallet();
      const accounts = await Promise.all(["a", "b", "c", "d"].map((n) => account(`${n}@example.com`)));
      const prepared = await Promise.all(
        accounts.map(async (acc) => {
          const issued = (await requestNonce(acc, w.address)).body;
          return { acc, nonce: issued.nonce as string, sig: await w.signMessage(issued.message) };
        }),
      );
      const results = await Promise.all(prepared.map((p) => link(p.acc, p.nonce, p.sig)));
      assert.deepEqual(statusesOf(results), [200, 409, 409, 409]);
      assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "WALLET_TAKEN"));
      assert.equal(await db.user.count({ where: { walletAddress: w.address } }), 1);
    });

  });

  describe("roles stay off-chain", () => {
    let provider: JsonRpcProvider;
    before(async () => {
      provider = await requireLocalNode();
    });
    after(() => provider?.destroy());

    it("an EMPLOYER account with a linked wallet gets no on-chain employer role and no approval", async () => {
      const boss = await account("boss@example.com", "EMPLOYER");
      const w = randomWallet();
      assert.equal((await linkWallet(boss, w)).status, 200);
      const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
      assert.equal(await escrow.isEmployer(w.address), false);
      assert.equal(await db.workplaceSubmission.count(), 0); // no workplace approval either
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: boss.id } })).role, "EMPLOYER");
    });

    it("an ADMIN account (test DB only) links a wallet like any user; the backend role is not the on-chain admin", async () => {
      const admin = await account("admin@example.com", "ADMIN");
      const w = randomWallet();
      assert.equal((await linkWallet(admin, w)).status, 200);
      const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
      assert.notEqual((await escrow.admin()).toLowerCase(), w.address.toLowerCase());
    });
  });
});
