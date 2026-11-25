import { expect } from "chai";
import { domainOf, innerRevert, SIGNATURE_TTL, signCall, signRequest } from "./helpers/forwarder.js";
import {
  FORWARDER_NAME,
  lockedSum,
  networkHelpers,
  SettlementOutcome,
  Status,
  TERMS_HASH,
  WAGE,
} from "./helpers/jobEscrow.js";
import { ethers, metaFixture, relay, relayedCreateJob, relayedHiredJob } from "./helpers/meta.js";

const time = networkHelpers.time;
const OTHER_TERMS = ethers.id("other terms");

/**
 * What the relayer (or anyone else) can and cannot do with the ERC-2771 path. Failures of the inner call
 * surface from ERC2771Forwarder.execute only as Errors.FailedCall; the inner custom error is recovered by
 * simulating the forwarded call (innerRevert).
 */
describe("JobEscrow: relayed call security (ERC-2771)", function () {
  describe("the signed request cannot be changed, replayed or redirected", function () {
    it("rejects a request whose signer is not `from`", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      // the worker signs a request claiming to come from the employer
      const request = await signCall(f.wk, f.forwarder, f.escrow, "cancelJob", [jobId], { from: f.emp.address });
      expect(await f.forwarder.verify(request)).to.equal(false);
      await expect(f.forwarder.connect(f.relayer).execute(request))
        .to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner")
        .withArgs(f.wk.address, f.emp.address);
    });

    it("rejects any change to data, to, gas, value, deadline or signature after signing", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      const signed = await signCall(f.emp, f.forwarder, f.escrow, "hireWorker", [jobId, f.wk.address]);
      const nonceBefore = await f.forwarder.nonces(f.emp.address);
      const exec = (r: typeof signed, value = 0n) => f.forwarder.connect(f.relayer).execute(r, { value });

      const tampered = [
        { ...signed, data: f.escrow.interface.encodeFunctionData("hireWorker", [jobId, f.wk2.address]) },
        { ...signed, to: await f.token.getAddress() },
        { ...signed, gas: signed.gas + 1n },
        { ...signed, deadline: signed.deadline + 3600n },
        { ...signed, signature: signed.signature.slice(0, -2) + (signed.signature.endsWith("1b") ? "1c" : "1b") },
      ];
      for (const r of tampered) {
        await expect(exec(r)).to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner");
      }
      await expect(exec({ ...signed, value: 1n }, 1n)).to.be.revertedWithCustomError(
        f.forwarder,
        "ERC2771ForwarderInvalidSigner",
      );
      await expect(exec({ ...signed, value: 1n }, 0n)).to.be.revertedWithCustomError(
        f.forwarder,
        "ERC2771ForwarderMismatchedValue",
      );
      // redirected to a contract that does not trust this forwarder
      await expect(exec({ ...signed, to: f.relayer.address })).to.be.revertedWithCustomError(
        f.forwarder,
        "ERC2771UntrustfulTarget",
      );

      expect(await f.forwarder.nonces(f.emp.address)).to.equal(nonceBefore);
      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.FUNDED);
      await exec(signed); // the untouched request still works
      expect((await f.escrow.getJob(jobId)).worker).to.equal(f.wk.address);
    });

    it("rejects a request signed for another nonce, chain id or forwarder", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      const domain = await domainOf(f.forwarder);
      const call = f.escrow.interface.encodeFunctionData("cancelJob", [jobId]);
      const exec = (r: Awaited<ReturnType<typeof signRequest>>) => f.forwarder.connect(f.relayer).execute(r);

      const future = await signRequest(f.emp, f.forwarder, f.escrowAddress, call, {
        nonce: (await f.forwarder.nonces(f.emp.address)) + 1n,
      });
      await expect(exec(future)).to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner");

      const otherChain = await signRequest(f.emp, f.forwarder, f.escrowAddress, call, {
        domain: { ...domain, chainId: 11155111n },
      });
      await expect(exec(otherChain)).to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner");

      // a second forwarder with the same name: its signatures do not verify here, and the escrow does not trust it
      const other = await ethers.deployContract("ERC2771Forwarder", [FORWARDER_NAME]);
      const forOther = await signRequest(f.emp, f.forwarder, f.escrowAddress, call, {
        domain: { ...domain, verifyingContract: await other.getAddress() },
      });
      await expect(exec(forOther)).to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner");
      await expect(other.connect(f.relayer).execute(forOther))
        .to.be.revertedWithCustomError(other, "ERC2771UntrustfulTarget")
        .withArgs(f.escrowAddress, await other.getAddress());

      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.FUNDED);
    });

    it("executes a request once: replay of a successful request fails", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      await relay(f, f.emp, f.token, "faucet", []); // nonce 0 used
      const request = await signCall(f.emp, f.forwarder, f.token, "approve", [f.escrowAddress, WAGE]); // nonce 1
      await f.forwarder.connect(f.relayer).execute(request);
      expect(await f.forwarder.nonces(f.emp.address)).to.equal(2n);
      await expect(f.forwarder.connect(f.relayer).execute(request)).to.be.revertedWithCustomError(
        f.forwarder,
        "ERC2771ForwarderInvalidSigner",
      );
    });

    it("enforces the deadline: valid up to deadline (10 min), rejected one second later", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const now = BigInt(await time.latest());
      const request = await signCall(f.emp, f.forwarder, f.token, "faucet", []);
      expect(request.deadline).to.equal(now + SIGNATURE_TTL);

      const snapshot = await networkHelpers.takeSnapshot();
      await time.setNextBlockTimestamp(request.deadline);
      await f.forwarder.connect(f.relayer).execute(request); // block.timestamp == deadline: still valid
      await snapshot.restore();

      await time.setNextBlockTimestamp(request.deadline + 1n);
      await expect(f.forwarder.connect(f.relayer).execute(request))
        .to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderExpiredRequest")
        .withArgs(request.deadline);
      expect(await f.token.balanceOf(f.emp.address)).to.equal(0n);
    });
  });

  describe("no one can act for a user without the user's signature", function () {
    it("an untrusted caller cannot spoof the sender by appending an address to the calldata", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      await relay(f, f.emp, f.escrow, "hireWorker", [jobId, f.wk.address]);
      for (const caller of [f.outsider, f.relayer]) {
        const forged = ethers.concat([
          f.escrow.interface.encodeFunctionData("acceptHire", [jobId, 1n, TERMS_HASH]),
          f.wk.address,
        ]);
        await expect(caller.sendTransaction({ to: f.escrowAddress, data: forged }))
          .to.be.revertedWithCustomError(f.escrow, "NotOfferedWorker")
          .withArgs(jobId);
      }
      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.OFFERED);
    });

    it("the relayer cannot use a user's authority: no valid signature, no action; direct calls act as the relayer", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      const call = f.escrow.interface.encodeFunctionData("cancelJob", [jobId]);

      // relayer signs a request "from" the employer with its own key
      const selfSigned = await signRequest(f.relayer, f.forwarder, f.escrowAddress, call, { from: f.emp.address });
      await expect(f.forwarder.connect(f.relayer).execute(selfSigned))
        .to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner")
        .withArgs(f.relayer.address, f.emp.address);
      // a made-up signature
      await expect(
        f.forwarder.connect(f.relayer).execute({ ...selfSigned, signature: "0x" + "11".repeat(65) }),
      ).to.be.revertedWithCustomError(f.forwarder, "ERC2771ForwarderInvalidSigner");
      // direct call: the relayer is just an outsider
      await expect(f.escrow.connect(f.relayer).cancelJob(jobId)).to.be.revertedWithCustomError(
        f.escrow,
        "NotJobEmployer",
      );

      expect(await f.token.balanceOf(f.escrowAddress)).to.equal(WAGE);
      expect(await f.token.balanceOf(f.relayer.address)).to.equal(0n);
    });

    it("a signed request from a user without the right role or party fails inside (FailedCall), nonce kept", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { jobId } = await relayedCreateJob(f, f.emp);
      const outsider = f.wk2; // zero-ETH user with no relation to the job

      const cases = [
        { fn: "hireWorker", args: [jobId, outsider.address], inner: "NotJobEmployer" },
        { fn: "cancelJob", args: [jobId], inner: "NotJobEmployer" },
        { fn: "createJob", args: [WAGE, 2n ** 40n, 2n ** 40n + 1n, 1n, TERMS_HASH], inner: "NotEmployer" },
      ];
      for (const c of cases) {
        const request = await signCall(outsider, f.forwarder, f.escrow, c.fn, c.args);
        expect(await f.forwarder.verify(request)).to.equal(true); // the signature itself is valid
        // the forwarder does not bubble the inner custom error
        await expect(f.forwarder.connect(f.relayer).execute(request)).to.be.revertedWithCustomError(
          f.forwarder,
          "FailedCall",
        );
        expect(await innerRevert(f.escrow, f.forwarderAddress, request)).to.equal(c.inner);
      }
      expect(await f.forwarder.nonces(outsider.address)).to.equal(0n);
      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.FUNDED);
    });
  });

  describe("admin functions accept direct calls only", function () {
    it("grantEmployer / revokeEmployer / transferAdmin / acceptAdmin signed by the admin are blocked via the forwarder", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { admin, outsider } = f;
      const cases: [string, unknown[]][] = [
        ["grantEmployer", [outsider.address]],
        ["revokeEmployer", [f.employer.address]],
        ["transferAdmin", [outsider.address]],
      ];
      for (const [fn, args] of cases) {
        const request = await signCall(admin, f.forwarder, f.escrow, fn, args);
        await expect(f.forwarder.connect(f.relayer).execute(request)).to.be.revertedWithCustomError(
          f.forwarder,
          "FailedCall",
        );
        expect(await innerRevert(f.escrow, f.forwarderAddress, request)).to.equal("ForwardedCallNotAllowed");
      }
      expect(await f.escrow.isEmployer(outsider.address)).to.equal(false);
      expect(await f.escrow.isEmployer(f.employer.address)).to.equal(true);
      expect(await f.escrow.pendingAdmin()).to.equal(ethers.ZeroAddress);

      // acceptAdmin: the pending admin's relayed acceptance is blocked, its direct call works
      await f.escrow.connect(admin).transferAdmin(outsider.address);
      const accept = await signCall(outsider, f.forwarder, f.escrow, "acceptAdmin", []);
      await expect(f.forwarder.connect(f.relayer).execute(accept)).to.be.revertedWithCustomError(f.forwarder, "FailedCall");
      expect(await innerRevert(f.escrow, f.forwarderAddress, accept)).to.equal("ForwardedCallNotAllowed");
      expect(await f.escrow.admin()).to.equal(admin.address);
      await f.escrow.connect(outsider).acceptAdmin();
      expect(await f.escrow.admin()).to.equal(outsider.address);
    });

    it("an admin holding the employer role uses the relayer like any employer", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      await f.escrow.connect(f.admin).grantEmployer(f.admin.address); // direct
      const job = await relayedCreateJob(f, f.admin);
      expect((await f.escrow.getJob(job.jobId)).employer).to.equal(f.admin.address);
    });
  });

  describe("existing nonce and terms checks are unchanged on the relayed path", function () {
    it("stale offer / cancellation / settlement nonces and a wrong terms hash fail inside the forwarded call", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { emp, wk } = f;
      // offered / hired jobs start later than the disputed one, so they are still before work start
      const offered = await relayedCreateJob(f, emp, { startInHours: 72n });
      await relay(f, emp, f.escrow, "hireWorker", [offered.jobId, wk.address]);
      await relay(f, emp, f.escrow, "withdrawOffer", [offered.jobId, 1n]);
      await relay(f, emp, f.escrow, "hireWorker", [offered.jobId, wk.address]); // offer 2

      const hired = await relayedHiredJob(f, emp, wk, { startInHours: 72n });
      await relay(f, wk, f.escrow, "requestCancellation", [hired.jobId]);
      await relay(f, emp, f.escrow, "rejectCancellation", [hired.jobId, 1n]);
      await relay(f, wk, f.escrow, "requestCancellation", [hired.jobId]); // request 2

      const disputed = await relayedHiredJob(f, emp, wk);
      await time.increaseTo(disputed.workStart);
      await relay(f, emp, f.escrow, "raiseDispute", [disputed.jobId]);
      await relay(f, emp, f.escrow, "proposeSettlement", [disputed.jobId, SettlementOutcome.REFUND_EMPLOYER]);
      await relay(f, emp, f.escrow, "withdrawSettlement", [disputed.jobId, 1n]);
      await relay(f, emp, f.escrow, "proposeSettlement", [disputed.jobId, SettlementOutcome.PAY_WORKER]); // proposal 2

      const cases = [
        { who: wk, fn: "acceptHire", args: [offered.jobId, 1n, TERMS_HASH], inner: "OfferNonceMismatch" },
        { who: wk, fn: "acceptHire", args: [offered.jobId, 2n, OTHER_TERMS], inner: "TermsHashMismatch" },
        { who: emp, fn: "agreeCancellation", args: [hired.jobId, 1n], inner: "CancellationNonceMismatch" },
        {
          who: wk,
          fn: "agreeSettlement",
          args: [disputed.jobId, 1n, SettlementOutcome.PAY_WORKER],
          inner: "SettlementNonceMismatch",
        },
      ] as const;
      for (const c of cases) {
        const request = await signCall(c.who, f.forwarder, f.escrow, c.fn, [...c.args]);
        await expect(f.forwarder.connect(f.relayer).execute(request)).to.be.revertedWithCustomError(
          f.forwarder,
          "FailedCall",
        );
        expect(await innerRevert(f.escrow, f.forwarderAddress, request)).to.equal(c.inner);
      }
      // and the current versions go through
      await relay(f, wk, f.escrow, "acceptHire", [offered.jobId, 2n, TERMS_HASH]);
      await relay(f, emp, f.escrow, "agreeCancellation", [hired.jobId, 2n]);
      await relay(f, wk, f.escrow, "agreeSettlement", [disputed.jobId, 2n, SettlementOutcome.PAY_WORKER]);
      expect(await f.token.balanceOf(f.escrowAddress)).to.equal(await lockedSum(f.escrow));
    });
  });

  describe("failed requests, nonce races and leftover signatures", function () {
    it("a failed request does not consume the forwarder nonce and can be submitted again before its deadline", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { emp, wk, admin } = f;
      const { jobId } = await relayedCreateJob(f, emp);
      await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
      await f.escrow.connect(admin).revokeEmployer(emp.address);

      const accept = await signCall(wk, f.forwarder, f.escrow, "acceptHire", [jobId, 1n, TERMS_HASH]);
      await expect(f.forwarder.connect(f.relayer).execute(accept)).to.be.revertedWithCustomError(f.forwarder, "FailedCall");
      expect(await innerRevert(f.escrow, f.forwarderAddress, accept)).to.equal("NotEmployer");
      expect(await f.forwarder.nonces(wk.address)).to.equal(0n); // not consumed
      expect(await f.forwarder.verify(accept)).to.equal(true); // still a valid signed request

      // once the role is back, the very same signed request succeeds (within its 10-minute deadline)
      await f.escrow.connect(admin).grantEmployer(emp.address);
      await f.forwarder.connect(f.relayer).execute(accept);
      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.HIRED);
      expect(await f.forwarder.nonces(wk.address)).to.equal(1n);
    });

    it("two requests signed with the same forwarder nonce: only the first one mined can run", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { emp, wk } = f;
      const { jobId } = await relayedCreateJob(f, emp);
      await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
      const accept = await signCall(wk, f.forwarder, f.escrow, "acceptHire", [jobId, 1n, TERMS_HASH]);
      const reject = await signCall(wk, f.forwarder, f.escrow, "rejectOffer", [jobId, 1n]); // same nonce 0

      await networkHelpers.mine();
      await ethers.provider.send("evm_setAutomine", [false]);
      let first, second;
      try {
        first = await f.forwarder.connect(f.relayer).execute(reject, { gasLimit: 1_000_000n });
        second = await f.forwarder.connect(f.outsider).execute(accept, { gasLimit: 1_000_000n }); // anyone may submit
        await networkHelpers.mine();
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
      const r1 = (await ethers.provider.getTransactionReceipt(first.hash))!;
      const r2 = (await ethers.provider.getTransactionReceipt(second.hash))!;
      expect(r1.blockNumber).to.equal(r2.blockNumber);
      expect([r1.status, r2.status]).to.deep.equal([1, 0]);
      expect((await f.escrow.getJob(jobId)).status).to.equal(Status.FUNDED); // rejected, not hired
      expect(await f.forwarder.nonces(wk.address)).to.equal(1n);
    });

    it("a leftover signed request stays usable after a direct call until its deadline (documented limitation)", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { employer, worker } = f; // both hold ETH and can call directly
      const job = await relayedCreateJob(f, employer);
      await f.escrow.connect(employer).hireWorker(job.jobId, worker.address);
      await f.escrow.connect(worker).acceptHire(job.jobId, 1n, TERMS_HASH);

      // the worker signs a relayed cancellation request, but then requests directly instead
      const leftover = await signCall(worker, f.forwarder, f.escrow, "requestCancellation", [job.jobId]);
      await f.escrow.connect(worker).requestCancellation(job.jobId); // cancel nonce 1
      await f.escrow.connect(employer).rejectCancellation(job.jobId, 1n);

      // the unused signature still verifies and, if submitted, opens a second request
      expect(await f.forwarder.verify(leftover)).to.equal(true);
      await f.forwarder.connect(f.relayer).execute(leftover);
      expect(await f.escrow.pendingCancellationRequester(job.jobId)).to.equal(worker.address);
      expect((await f.escrow.getJob(job.jobId)).cancelNonce).to.equal(2n);

      // a leftover past its deadline can no longer be used
      const late = await signCall(worker, f.forwarder, f.escrow, "requestCancellation", [job.jobId]);
      await time.increase(SIGNATURE_TTL + 1n);
      await expect(f.forwarder.connect(f.relayer).execute(late)).to.be.revertedWithCustomError(
        f.forwarder,
        "ERC2771ForwarderExpiredRequest",
      );
    });

    it("a request whose action was already done directly fails inside and keeps its nonce", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { employer, worker } = f;
      const job = await relayedCreateJob(f, employer);
      await f.escrow.connect(employer).hireWorker(job.jobId, worker.address);
      const relayed = await signCall(worker, f.forwarder, f.escrow, "acceptHire", [job.jobId, 1n, TERMS_HASH]);
      await f.escrow.connect(worker).acceptHire(job.jobId, 1n, TERMS_HASH); // done directly first

      await expect(f.forwarder.connect(f.relayer).execute(relayed)).to.be.revertedWithCustomError(f.forwarder, "FailedCall");
      expect(await innerRevert(f.escrow, f.forwarderAddress, relayed)).to.equal("InvalidStatus");
      expect(await f.forwarder.nonces(worker.address)).to.equal(0n);
    });
  });
  describe("executeBatch (not used by SlotIn, but callable by anyone on the standard forwarder)", function () {
    it("an inner failure does not revert the batch: the nonce is consumed and success=false is emitted", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { emp, wk, admin } = f;
      const { jobId } = await relayedCreateJob(f, emp);
      await relay(f, emp, f.escrow, "hireWorker", [jobId, wk.address]);
      await f.escrow.connect(admin).revokeEmployer(emp.address); // acceptance now fails inside

      for (const refundReceiver of [ethers.ZeroAddress, f.relayer.address]) {
        const snapshot = await networkHelpers.takeSnapshot();
        const accept = await signCall(wk, f.forwarder, f.escrow, "acceptHire", [jobId, 1n, TERMS_HASH]);
        // via execute: reverts, nonce kept
        await expect(f.forwarder.connect(f.relayer).execute(accept)).to.be.revertedWithCustomError(f.forwarder, "FailedCall");
        // via executeBatch (either mode): the transaction succeeds, the request is spent as failed
        const tx = f.forwarder.connect(f.outsider).executeBatch([accept], refundReceiver);
        await expect(tx).to.emit(f.forwarder, "ExecutedForwardRequest").withArgs(wk.address, 0n, false);
        await expect(tx).to.not.emit(f.escrow, "WorkerHired");
        expect(await f.forwarder.nonces(wk.address)).to.equal(1n); // consumed
        expect((await f.escrow.getJob(jobId)).status).to.equal(Status.OFFERED);
        // the signed request can no longer be used, even after the cause is fixed
        await f.escrow.connect(admin).grantEmployer(emp.address);
        await expect(f.forwarder.connect(f.relayer).execute(accept)).to.be.revertedWithCustomError(
          f.forwarder,
          "ERC2771ForwarderInvalidSigner",
        );
        await snapshot.restore();
      }
    });

    it("a batch of several users' requests: each result and actor comes from that request's own events", async function () {
      const f = await networkHelpers.loadFixture(metaFixture);
      const { emp, wk, wk2 } = f;
      const a = await relayedCreateJob(f, emp);
      const b = await relayedCreateJob(f, emp);
      const requests = [
        await signCall(emp, f.forwarder, f.escrow, "hireWorker", [a.jobId, wk.address]), // succeeds
        await signCall(wk2, f.forwarder, f.escrow, "acceptHire", [a.jobId, 1n, TERMS_HASH]), // not the offered worker: fails
        await signCall(emp, f.forwarder, f.escrow, "cancelJob", [b.jobId], { nonce: (await f.forwarder.nonces(emp.address)) + 1n }), // succeeds
      ];
      const receipt = (await (await f.forwarder.connect(f.outsider).executeBatch(requests, f.outsider.address)).wait())!;

      // group the escrow logs that precede each ExecutedForwardRequest (the forwarder emits it after the call)
      const groups: { signer: string; success: boolean; escrowEvents: string[]; actors: string[] }[] = [];
      let pending: { name: string; actor: string }[] = [];
      for (const log of receipt.logs) {
        if (log.address === f.escrowAddress) {
          const e = f.escrow.interface.parseLog(log)!;
          pending.push({ name: e.name, actor: e.name === "JobFinalized" ? e.args.actor : e.args.employer });
        } else if (log.address === f.forwarderAddress) {
          const e = f.forwarder.interface.parseLog(log)!;
          groups.push({
            signer: e.args.signer,
            success: e.args.success,
            escrowEvents: pending.map((p) => p.name),
            actors: pending.map((p) => p.actor),
          });
          pending = [];
        }
      }
      expect(groups).to.deep.equal([
        { signer: emp.address, success: true, escrowEvents: ["WorkerOffered"], actors: [emp.address] },
        { signer: wk2.address, success: false, escrowEvents: [], actors: [] },
        { signer: emp.address, success: true, escrowEvents: ["JobFinalized"], actors: [emp.address] },
      ]);
      expect(receipt.from).to.equal(f.outsider.address); // a third party submitted the batch
      expect((await f.escrow.getJob(a.jobId)).status).to.equal(Status.OFFERED);
      expect((await f.escrow.getJob(b.jobId)).status).to.equal(Status.CANCELLED);
    });
  });
});
