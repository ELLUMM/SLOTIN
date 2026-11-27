import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { describe, it } from "node:test";
import { Wallet } from "ethers";
import { BACKEND_ROOT, EnvError, isPublicHardhatKey, loadEnv, PUBLIC_HARDHAT_ADDRESSES } from "../src/config/env.ts";

const LOCAL = {
  CHAIN_NETWORK: "localhost",
  RPC_URL: "http://127.0.0.1:8545",
  DEPLOYMENT_FILE: "../contracts/deployments/localhost.json",
  DATABASE_URL: "file:./data/local.db",
  RELAYER_ACCOUNT_INDEX: "19",
  JWT_SECRET: randomBytes(32).toString("hex"), // generated at run time
  APP_ORIGIN: "http://localhost:5173",
};
// keys are generated at run time; no private key is written in the repository
const DEDICATED = Wallet.createRandom();
const DEDICATED_KEY = DEDICATED.privateKey;
// stands in for a "public" key: its address is put on the public list for the refusal test
const PUBLICISED = Wallet.createRandom();
const problemsOf = (src: Record<string, string | undefined>, publicAddresses?: readonly string[]) => {
  try {
    loadEnv(src, { publicAddresses });
  } catch (e) {
    assert.ok(e instanceof EnvError);
    return e.problems.join("\n");
  }
  assert.fail("expected EnvError");
};

describe("config/env", () => {
  it("parses a local configuration, applies defaults and resolves paths from backend/", () => {
    const env = loadEnv(LOCAL);
    assert.equal(env.port, 4000);
    assert.equal(env.signatureTtlSeconds, 600);
    assert.deepEqual(env.relayer, { kind: "node-account", index: 19 });
    assert.equal(env.deploymentFile, path.resolve(BACKEND_ROOT, "../contracts/deployments/localhost.json"));
    assert.equal(env.databaseUrl, `file:${path.resolve(BACKEND_ROOT, "data/local.db")}`);
  });

  it("rejects missing or malformed values and names the variable without echoing it", () => {
    const p = problemsOf({ ...LOCAL, RPC_URL: "not a url secret-token", DATABASE_URL: "postgres://x", CHAIN_NETWORK: undefined });
    assert.match(p, /RPC_URL/);
    assert.match(p, /DATABASE_URL/);
    assert.match(p, /CHAIN_NETWORK/);
    assert.doesNotMatch(p, /secret-token/);
    assert.match(problemsOf({ ...LOCAL, SIGNATURE_TTL_SECONDS: "0" }), /SIGNATURE_TTL_SECONDS/);
    assert.match(problemsOf({ ...LOCAL, PORT: "70000" }), /PORT/);
    assert.match(problemsOf({ ...LOCAL, PORT: "-1" }), /PORT/);
  });

  it("localhost: requires an account index and refuses a private key", () => {
    assert.match(problemsOf({ ...LOCAL, RELAYER_ACCOUNT_INDEX: undefined }), /RELAYER_ACCOUNT_INDEX/);
    const p = problemsOf({ ...LOCAL, RELAYER_PRIVATE_KEY: DEDICATED_KEY });
    assert.match(p, /RELAYER_PRIVATE_KEY/);
    assert.doesNotMatch(p, new RegExp(DEDICATED_KEY.slice(2, 20)));
  });

  it("sepolia: requires a dedicated key, refuses public Hardhat keys and account indexes", () => {
    const sepolia = { ...LOCAL, CHAIN_NETWORK: "sepolia", RELAYER_ACCOUNT_INDEX: undefined, RPC_URL: "https://rpc.example/key123", CAREER_DEPLOYMENT_FILE: "../contracts/deployments/sepolia.career.json" };
    // the CareerSBT record has no default outside localhost
    assert.match(problemsOf({ ...sepolia, CAREER_DEPLOYMENT_FILE: undefined, RELAYER_PRIVATE_KEY: DEDICATED_KEY }), /CAREER_DEPLOYMENT_FILE: required outside localhost/);
    assert.match(problemsOf(sepolia), /RELAYER_PRIVATE_KEY: required/);
    assert.match(
      problemsOf({ ...sepolia, RELAYER_PRIVATE_KEY: PUBLICISED.privateKey }, [...PUBLIC_HARDHAT_ADDRESSES, PUBLICISED.address]),
      /public Hardhat development key/,
    );
    assert.match(problemsOf({ ...sepolia, RELAYER_PRIVATE_KEY: DEDICATED_KEY, RELAYER_ACCOUNT_INDEX: "3" }), /only used on localhost/);
    const env = loadEnv({ ...sepolia, RELAYER_PRIVATE_KEY: DEDICATED_KEY });
    assert.equal(env.relayer.kind, "private-key");
    assert.equal(isPublicHardhatKey(PUBLICISED.privateKey, [PUBLICISED.address]), true);
    assert.equal(isPublicHardhatKey(DEDICATED_KEY), false);
    // the default list holds the 20 Hardhat accounts, e.g. #0 (deployer) and #19 (local relayer)
    assert.equal(PUBLIC_HARDHAT_ADDRESSES.length, 20);
    assert.equal(PUBLIC_HARDHAT_ADDRESSES[0], "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
  });

  it("treats empty values as unset", () => {
    assert.deepEqual(loadEnv({ ...LOCAL, RELAYER_PRIVATE_KEY: "" }).relayer, { kind: "node-account", index: 19 });
  });

  it("confirmations: 1 on localhost, 2 on sepolia by default; both configurable", () => {
    const local = loadEnv(LOCAL);
    assert.deepEqual([local.chainConfirmations, local.career.confirmations], [1, 1]);
    const sepolia = loadEnv({ ...LOCAL, CHAIN_NETWORK: "sepolia", RELAYER_ACCOUNT_INDEX: undefined, RPC_URL: "https://rpc.example/key123", CAREER_DEPLOYMENT_FILE: "../contracts/deployments/sepolia.career.json", RELAYER_PRIVATE_KEY: DEDICATED_KEY });
    assert.deepEqual([sepolia.chainConfirmations, sepolia.career.confirmations], [2, 2]);
    const custom = loadEnv({ ...LOCAL, CHAIN_CONFIRMATIONS: "3", CAREER_CONFIRMATIONS: "4" });
    assert.deepEqual([custom.chainConfirmations, custom.career.confirmations], [3, 4]);
    assert.match(problemsOf({ ...LOCAL, CHAIN_CONFIRMATIONS: "0" }), /CHAIN_CONFIRMATIONS/);
  });
});
