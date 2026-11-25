import { expect } from "chai";
import type { BaseContract } from "ethers";
import { type SignOptions, signCall, type TypedDataSigner, zeroEthWallet } from "./forwarder.js";
import { deployEscrowFixture, ethers, schedule, TERMS_HASH, WAGE, WorkCategory } from "./jobEscrow.js";

/**
 * Base fixture plus three users with no ETH at all (employer, worker, second worker). The admin grants
 * the employer role directly; everything the users do afterwards goes through the relayer.
 */
export async function metaFixture() {
  const f = await deployEscrowFixture();
  const emp = zeroEthWallet();
  const wk = zeroEthWallet();
  const wk2 = zeroEthWallet();
  await f.escrow.connect(f.admin).grantEmployer(emp.address);
  return { ...f, emp, wk, wk2 };
}

export type MetaFixture = Awaited<ReturnType<typeof metaFixture>>;

/** Gas the relayer has paid in this test (sum over relayed receipts). */
export const relayerSpend = { total: 0n };

/**
 * Signs `fn(args)` as `user`, has the relayer submit it through the forwarder and checks that the
 * forwarder executed it successfully for `user`. Returns the receipt.
 */
export async function relay(
  f: MetaFixture,
  user: TypedDataSigner,
  target: BaseContract,
  fn: string,
  args: unknown[],
  opts: SignOptions = {},
) {
  const request = await signCall(user, f.forwarder, target, fn, args, opts);
  const tx = await f.forwarder.connect(f.relayer).execute(request);
  const receipt = (await tx.wait())!;
  relayerSpend.total += receipt.gasUsed * receipt.gasPrice;
  const executed = receipt.logs
    .map((l) => {
      try {
        return f.forwarder.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((e) => e?.name === "ExecutedForwardRequest")!;
  expect([executed.args.signer, executed.args.success]).to.deep.equal([await user.getAddress(), true]);
  expect(receipt.from).to.equal(f.relayer.address);
  return receipt;
}

/** Parses the escrow events of a receipt. */
export function escrowEvents(f: MetaFixture, receipt: { logs: readonly { address: string; topics: readonly string[]; data: string }[] }) {
  return receipt.logs
    .filter((l) => l.address.toLowerCase() === f.escrowAddress.toLowerCase())
    .map((l) => f.escrow.interface.parseLog({ topics: [...l.topics], data: l.data })!);
}

/** Employer flow from the funding policy: faucet (if needed) → approve exactly `wage` → check allowance → createJob. */
export async function relayedCreateJob(
  f: MetaFixture,
  employer: TypedDataSigner,
  { wage = WAGE, startInHours = 24n, durationHours = 8n, workCategoryCode = WorkCategory.CAFE, termsHash = TERMS_HASH } = {},
) {
  const employerAddress = await employer.getAddress();
  if ((await f.token.balanceOf(employerAddress)) < wage) await relay(f, employer, f.token, "faucet", []);
  await relay(f, employer, f.token, "approve", [f.escrowAddress, wage]);
  expect(await f.token.allowance(employerAddress, f.escrowAddress)).to.equal(wage);

  const { workStart, workEnd } = await schedule(startInHours, durationHours);
  const jobId = await f.escrow.nextJobId();
  const receipt = await relay(f, employer, f.escrow, "createJob", [wage, workStart, workEnd, workCategoryCode, termsHash]);
  return { jobId, wage, workStart, workEnd, termsHash, receipt };
}

/** createJob → hireWorker → acceptHire, all relayed. */
export async function relayedHiredJob(f: MetaFixture, employer: TypedDataSigner, worker: TypedDataSigner, opts = {}) {
  const job = await relayedCreateJob(f, employer, opts);
  await relay(f, employer, f.escrow, "hireWorker", [job.jobId, await worker.getAddress()]);
  const offerNonce = (await f.escrow.getJob(job.jobId)).offerNonce;
  await relay(f, worker, f.escrow, "acceptHire", [job.jobId, offerNonce, job.termsHash]);
  return job;
}

export { ethers };
