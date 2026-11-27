/**
 * Append-only demo seed for the LOCAL development chain and database (approved M4 seed): one EMPLOYER account
 * with Hardhat account #5 as its wallet, one approved convenience-store workplace (fictitious business
 * number), the on-chain employer role (grantEmployer sent by the JobEscrow admin, unlocked node account #0)
 * and test tokens (MockToken.faucet from account #5). Existing accounts and data are kept; nothing is
 * deleted or overwritten. Refuses outside CHAIN_NETWORK=localhost / data/local.db, when the email or wallet
 * is already used, or when the business number already has an approved workplace.
 * The password comes from the environment and is never printed.
 *
 * Usage: SEED_EMPLOYER_EMAIL=boss@slotin.test SEED_EMPLOYER_PASSWORD='<15+ chars>' npm run dev:seed-employer
 */
import path from "node:path";
import { Contract, getAddress, JsonRpcProvider } from "ethers";
import { hashPassword, passwordProblem } from "../src/auth/password.ts";
import { loadDeploymentRecord } from "../src/chain/deployment.ts";
import { BACKEND_ROOT, loadEnv } from "../src/config/env.ts";
import { createDb } from "../src/db/client.ts";
import { hasValidCheckDigit, normalizeBusinessNumber } from "../src/modules/workplaces/business-number.ts";

function fail(msg: string): never {
  console.error(`REFUSED: ${msg}`);
  process.exit(1);
}

const env = loadEnv();
const dbFile = new URL(env.databaseUrl.replace(/^file:/, "file://")).pathname;
if (env.network !== "localhost" || path.resolve(dbFile) !== path.resolve(BACKEND_ROOT, "data", "local.db")) fail("only for CHAIN_NETWORK=localhost with data/local.db");
const email = (process.env.SEED_EMPLOYER_EMAIL ?? "").trim().toLowerCase();
const password = process.env.SEED_EMPLOYER_PASSWORD ?? "";
if (!/^[^\s@]+@[^\s@]+$/.test(email)) fail("set SEED_EMPLOYER_EMAIL");
const problem = passwordProblem(password);
if (problem !== null) fail(`SEED_EMPLOYER_PASSWORD: ${problem}`);
const businessNumber = normalizeBusinessNumber(process.env.SEED_BUSINESS_NUMBER ?? "123-45-67891");
if (businessNumber === null || !hasValidCheckDigit(businessNumber)) fail("SEED_BUSINESS_NUMBER is not a valid (fictitious) business number");

const provider = new JsonRpcProvider(env.rpcUrl, undefined, { staticNetwork: true });
const db = createDb(env.databaseUrl);
try {
  if (Number((await provider.getNetwork()).chainId) !== 31337) fail("not the local chain (31337)");
  const record = await loadDeploymentRecord(env.deploymentFile);
  const accounts: string[] = await provider.send("eth_accounts", []);
  const adminSigner = await provider.getSigner(0);
  const bossSigner = await provider.getSigner(5);
  const wallet = getAddress(accounts[5]);
  const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, adminSigner);
  const token = new Contract(record.contracts.MockToken.address, record.contracts.MockToken.abi as never, bossSigner);
  if (getAddress(await escrow.getFunction("admin")()) !== getAddress(accounts[0])) fail("node account #0 is not the JobEscrow admin");
  if ((await db.user.count({ where: { email } })) > 0) fail(`${email} already exists`);
  if ((await db.user.count({ where: { walletAddress: wallet } })) > 0) fail(`wallet ${wallet} (account #5) is already linked to an account`);
  if ((await db.workplace.count({ where: { approvedBusinessNumber: businessNumber } })) > 0) fail("this business number already has an approved workplace");

  const admin = await db.user.findFirst({ where: { role: "ADMIN" }, orderBy: { id: "asc" } });
  const now = new Date();
  const { user, workplace } = await db.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, passwordHash: await hashPassword(password), role: "EMPLOYER", walletAddress: wallet, walletLinkedAt: now } });
    const w = await tx.workplace.create({ data: { ownerId: user.id, businessNumber } });
    const sub = await tx.workplaceSubmission.create({
      data: { workplaceId: w.id, name: "가상 편의점 데모점", address: "서울특별시 가상구 데모로 1 (가상 주소)", workCategoryCode: 3, status: "APPROVED", reviewedById: admin?.id ?? null, reviewedAt: now },
    });
    const workplace = await tx.workplace.update({ where: { id: w.id }, data: { approvedSubmissionId: sub.id, approvedBusinessNumber: businessNumber } });
    return { user, workplace };
  });
  console.log(`EMPLOYER account: id ${user.id}, ${user.email}, wallet ${wallet} (Hardhat #5)`);
  console.log(`approved workplace: id ${workplace.id}, 가상 편의점 데모점, category 3, business number ${businessNumber}`);

  if (await escrow.getFunction("isEmployer")(wallet)) console.log("on-chain employer role: already granted");
  else {
    const tx = await escrow.getFunction("grantEmployer")(wallet);
    await tx.wait();
    console.log(`on-chain employer role granted (tx ${tx.hash})`);
  }
  const f = await token.getFunction("faucet")();
  await f.wait();
  console.log(`test tokens: faucet +1000 SLOT (tx ${f.hash}), balance ${(await token.getFunction("balanceOf")(wallet)).toString()} (18 decimals)`);
} finally {
  await db.$disconnect();
  provider.destroy();
}
