/**
 * Stage 9 against a real chain (npm run test:chain): an isolated Hardhat node on port 8546 started by
 * scripts/test-chain.mjs, with contracts freshly deployed here from the compiled artifacts. The admin's
 * grantEmployer / revokeEmployer are sent by an unlocked test-node account (standing in for the admin's
 * MetaMask); the backend only reads admin() and isEmployer().
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, type JsonRpcSigner } from "ethers";
import type { DeploymentRecord } from "../../../shared/deployment/verify.ts";
import type { EmployerRoles } from "../../src/chain/employer-roles.ts";
import { BACKEND_ROOT } from "../../src/config/env.ts";
import type { Db } from "../../src/db/client.ts";
import { requireApprovedWorkplace } from "../../src/modules/workplaces/service.ts";
import { emptyTestDb, startTestApi, type TestApi } from "../helpers.ts";
import { BN, doc, makeUser, sendForm, type TestUser, workplaceFields } from "../review-helpers.ts";

const RPC = process.env.SLOTIN_TEST_CHAIN_RPC;
if (RPC === undefined || new URL(RPC).port !== "8546") throw new Error("run with `npm run test:chain` (isolated node on port 8546)");

const ARTIFACTS = path.resolve(BACKEND_ROOT, "..", "contracts", "artifacts");
const artifact = async (rel: string) => JSON.parse(await fs.readFile(path.join(ARTIFACTS, rel), "utf8")) as { abi: never; bytecode: string };

async function deploy(signer: JsonRpcSigner) {
  const fwd = await artifact("@openzeppelin/contracts/metatx/ERC2771Forwarder.sol/ERC2771Forwarder.json");
  const token = await artifact("contracts/MockToken.sol/MockToken.json");
  const escrow = await artifact("contracts/JobEscrow.sol/JobEscrow.json");
  const forwarder = await (await new ContractFactory(fwd.abi, fwd.bytecode, signer).deploy("SlotInTestForwarder")).waitForDeployment();
  const mock = await (await new ContractFactory(token.abi, token.bytecode, signer).deploy(await forwarder.getAddress())).waitForDeployment();
  const job = await (await new ContractFactory(escrow.abi, escrow.bytecode, signer).deploy(await mock.getAddress(), await forwarder.getAddress())).waitForDeployment();
  const entry = async (c: { getAddress(): Promise<string> }, abi: never) => ({ address: await c.getAddress(), abi });
  return {
    escrow: new Contract(await job.getAddress(), escrow.abi, signer),
    // only what createApp's /config reads; this record is never written anywhere
    record: {
      chainId: 31337,
      deployBlock: 0,
      forwarderDomain: { name: "SlotInTestForwarder", version: "1" },
      contracts: { Forwarder: await entry(forwarder, fwd.abi), MockToken: await entry(mock, token.abi), JobEscrow: await entry(job, escrow.abi) },
    } as unknown as DeploymentRecord,
  };
}

describe("workplace approval with the real on-chain employer role (isolated test node)", () => {
  let provider: JsonRpcProvider;
  let db: Db;
  let api: TestApi;
  let escrow: Contract;
  let roles: EmployerRoles;
  let admin: TestUser;
  let impostor: TestUser;
  let boss: TestUser;

  before(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    const accounts: string[] = await provider.send("eth_accounts", []);
    const deployed = await deploy(await provider.getSigner(0));
    escrow = deployed.escrow;
    roles = {
      admin: () => escrow.getFunction("admin")() as Promise<string>,
      isEmployer: (a) => escrow.getFunction("isEmployer")(a) as Promise<boolean>,
    };
    db = await emptyTestDb();
    api = await startTestApi(db, { record: deployed.record, roles });
    admin = await makeUser(db, "admin@example.test", "ADMIN", { wallet: accounts[0] });
    impostor = await makeUser(db, "impostor@example.test", "ADMIN", { wallet: accounts[2] });
    boss = await makeUser(db, "boss@example.test", "EMPLOYER", { wallet: accounts[1] });
  });
  after(async () => {
    await api?.close();
    await db?.$disconnect();
    provider?.destroy();
  });

  const apply = (over: Record<string, string> = {}) => sendForm(api, "/workplaces", boss, workplaceFields(over), [doc()]);
  const permissions = async () => (await api.request("GET", "/admin/employer-permissions", undefined, admin.headers)).body;
  const access = async (workplaceId: number) =>
    requireApprovedWorkplace({ db, roles }, await db.user.findUniqueOrThrow({ where: { id: boss.id } }), workplaceId);

  it("runs on a fresh deployment where the deployer is admin and nobody is an employer", async () => {
    assert.equal(Number((await provider.getNetwork()).chainId), 31337);
    assert.equal((await roles.admin()).toLowerCase(), admin.wallet!.toLowerCase());
    assert.equal(await roles.isEmployer(boss.wallet!), false);
  });

  it("approve -> grant -> second workplace -> revoke one -> revoke last -> revokeEmployer, checked against the chain", async () => {
    const first = await apply();
    const firstSubmission = first.body.workplace.pending.id;

    const denied = await api.request("POST", `/admin/workplace-submissions/${firstSubmission}/approve`, {}, impostor.headers);
    assert.equal(denied.body.error.code, "ADMIN_WALLET_MISMATCH"); // linked wallet is not admin() on-chain

    const approved = await api.request("POST", `/admin/workplace-submissions/${firstSubmission}/approve`, {}, admin.headers);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.employerRole.action, "GRANT_EMPLOYER");
    await assert.rejects(access(first.body.workplace.id), { code: "EMPLOYER_ROLE_MISSING" });
    assert.equal((await permissions()).mismatches, 1);

    await (await escrow.getFunction("grantEmployer")(boss.wallet)).wait(); // the admin's own transaction
    assert.equal(await roles.isEmployer(boss.wallet!), true);
    assert.equal((await permissions()).mismatches, 0);
    assert.equal((await access(first.body.workplace.id)).approved.workCategoryCode, 1);

    const second = await apply({ businessNumber: BN.b, workCategoryCode: "3" });
    const secondApproved = await api.request("POST", `/admin/workplace-submissions/${second.body.workplace.pending.id}/approve`, {}, admin.headers);
    assert.equal(secondApproved.body.employerRole.action, null); // already an employer: no transaction needed

    const revokeFirst = await api.request("POST", `/admin/workplaces/${first.body.workplace.id}/revoke`, { reason: "철회 테스트" }, admin.headers);
    assert.equal(revokeFirst.body.employerRole.action, null); // another approved workplace keeps the role
    await assert.rejects(access(first.body.workplace.id), { code: "WORKPLACE_NOT_APPROVED" });
    assert.equal((await access(second.body.workplace.id)).approved.workCategoryCode, 3);

    const revokeLast = await api.request("POST", `/admin/workplaces/${second.body.workplace.id}/revoke`, { reason: "철회 테스트" }, admin.headers);
    assert.equal(revokeLast.body.employerRole.action, "REVOKE_EMPLOYER");
    assert.equal((await permissions()).employers[0].action, "REVOKE_EMPLOYER");
    await (await escrow.getFunction("revokeEmployer")(boss.wallet)).wait();
    assert.equal(await roles.isEmployer(boss.wallet!), false);
    assert.equal((await permissions()).mismatches, 0);
  });

  it("after an on-chain admin transfer the old admin's wallet no longer passes the check", async () => {
    const next = await apply({ businessNumber: BN.c });
    await (await escrow.getFunction("transferAdmin")(impostor.wallet)).wait();
    const asNew = escrow.connect(await provider.getSigner(2)) as Contract;
    await (await asNew.getFunction("acceptAdmin")()).wait();
    const old = await api.request("POST", `/admin/workplace-submissions/${next.body.workplace.pending.id}/approve`, {}, admin.headers);
    assert.equal(old.body.error.code, "ADMIN_WALLET_MISMATCH");
    const ok = await api.request("POST", `/admin/workplace-submissions/${next.body.workplace.pending.id}/approve`, {}, impostor.headers);
    assert.equal(ok.status, 200);
    assert.equal((await permissions()).adminWallet.matches, false); // `admin` is no longer the on-chain admin
  });
});
