/**
 * Backend entry point: load and validate the configuration, run the startup checks (chain and
 * deployment record, relayer, DB binding) and only then listen. Any failure stops the process with
 * the reasons (exit code 1). Usage: npm start (reads .env via Node's --env-file).
 */
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { Contract, JsonRpcProvider } from "ethers";
import { createApp } from "./app.js";
import { type Env, loadEnv } from "./config/env.js";
import { geminiClassifier } from "./modules/credentials/extract/classifier.js";
import { loadDeploymentRecord } from "./chain/deployment.js";
import { runStartupChecks, type StartupReport } from "./chain/startup.js";
import { ethersCareerChain } from "./chain/career.js";
import { ethersJobChain } from "./chain/jobs.js";
import { ethersRelayNetwork } from "./chain/relay.js";
import { ethersHistoryChain } from "./chain/history.js";
import { checkCareerDeployment, loadCareerRecord } from "./chain/career-startup.js";
import { reconcileAll } from "./modules/credentials/service.js";
import { reconcileRevocations } from "./modules/credentials/revocations.js";
import { type CidStore, MemoryCidStore, PinataCidStore } from "./storage/ipfs.js";
import { createDb, type Db } from "./db/client.js";
import { EvidenceStore } from "./storage/evidence.js";

export interface Running {
  server: Server;
  port: number;
  report: StartupReport;
  close(): Promise<void>;
}

/** Starts the backend for `env`. Throws (and leaves nothing running) if a startup check fails. */
export async function startServer(env: Env, log: (line: string) => void = console.log): Promise<Running> {
  const provider = new JsonRpcProvider(env.rpcUrl);
  const db: Db = createDb(env.databaseUrl);
  try {
    const record = await loadDeploymentRecord(env.deploymentFile);
    const report = await runStartupChecks(env, provider, record, db);
    log(`Startup checks passed (${report.deployment.length} deployment, ${report.relayer.length} relayer checks)`);
    log(`Network ${env.network}, chainId ${record.chainId}, JobEscrow ${record.contracts.JobEscrow.address}`);
    log(`Relayer ${report.relayerAddress} (${env.relayer.kind}), database binding ${report.binding.status}`);
    const careerRecord = await loadCareerRecord(env.career.deploymentFile);
    const careerCheck = await checkCareerDeployment(provider, careerRecord, record, db);
    log(`CareerSBT ${careerRecord.address} (${careerCheck.checks.length} checks), binding ${careerCheck.binding}; IPFS store ${env.career.ipfsStore}${env.career.ipfsStore === "memory" ? " (development: lost on restart)" : ` (gateway ${env.career.gatewayUrl})`}`);
    const ipfs: CidStore =
      env.career.ipfsStore === "pinata" ? new PinataCidStore({ jwt: env.career.pinataJwt!, gateway: env.career.gatewayUrl! }) : new MemoryCidStore();
    const career = {
      record: careerRecord,
      chain: ethersCareerChain({
        provider,
        address: careerRecord.address,
        abi: careerRecord.abi,
        chainId: careerRecord.chainId,
        policyHash: careerRecord.consentPolicyHash,
        deployBlock: careerRecord.deployBlock,
        logChunkBlocks: env.logChunkBlocks, // same range limit as the trade history
      }),
      ipfs,
      gateways:
        env.career.ipfsStore === "pinata" ? [`${env.career.gatewayUrl!.replace(/\/+$/, "")}/ipfs/`, ...env.career.publicGateways.map((g) => `${g}/ipfs/`)] : ["/ipfs/"],
      hpke: new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() }),
      consentTtlSeconds: env.career.consentTtlSeconds,
      confirmations: env.career.confirmations,
      approvedRetentionDays: env.career.approvedRetentionDays,
      // career PDF extraction: names-only classification when a Gemini key is set (the key is never logged)
      extraction: {
        classifier:
          env.extraction.geminiApiKey === undefined
            ? null
            : geminiClassifier({ apiKey: env.extraction.geminiApiKey, model: env.extraction.geminiModel, timeoutMs: env.extraction.llmTimeoutMs }),
        adminLimit: env.extraction.adminLimit,
      },
    };
    log(`Client address for IP limits: ${env.auth.trustProxy === undefined ? "TCP peer (no trusted proxy)" : `X-Forwarded-For via trusted proxy ${env.auth.trustProxy.join(", ")}`}`);
    log(`Career extraction: ${career.extraction.classifier === null ? "no category classification (GEMINI_API_KEY not set)" : `workplace-name classification with ${env.extraction.geminiModel}`}`);
    const store = new EvidenceStore(env.storageDir);

    const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
    // the relayer must not own CareerSBT either (it holds no privilege anywhere, §9-9)
    const careerOwner = await career.chain.owner();
    if (careerOwner.toLowerCase() === report.relayerAddress.toLowerCase()) throw new Error(`The relayer ${report.relayerAddress} is the CareerSBT owner; use a separate gas-only account`);
    const net = await ethersRelayNetwork({ provider, forwarder: record.contracts.Forwarder.address, chainId: record.chainId, domain: record.forwarderDomain, relayer: env.relayer });
    if (net.relayer.toLowerCase() !== report.relayerAddress.toLowerCase()) throw new Error("relayer address mismatch");
    log(`Gas sponsoring: forwarder ${net.forwarder}, limits worker ${env.relay.workerDailyLimit}/24h, employer ${env.relay.employerDailyLimit}/24h, faucet ${env.relay.faucetDailyLimit}/24h`);
    const history = ethersHistoryChain({
      provider,
      chainId: record.chainId,
      deployBlock: record.deployBlock,
      escrow: { address: record.contracts.JobEscrow.address, abi: record.contracts.JobEscrow.abi as unknown[] },
      token: { address: record.contracts.MockToken.address, abi: record.contracts.MockToken.abi as unknown[] },
      forwarder: record.contracts.Forwarder.address,
      logChunkBlocks: env.logChunkBlocks,
    });
    log(`Trade history: logs from block ${record.deployBlock}, ${env.logChunkBlocks === 0 ? "no range limit" : `${env.logChunkBlocks} blocks per request`}`);
    const app = createApp({
      history,
      relay: { net, limits: env.relay },
      chainConfirmations: env.chainConfirmations,
      jobs: ethersJobChain({
        provider,
        escrow: record.contracts.JobEscrow.address,
        abi: record.contracts.JobEscrow.abi as unknown[],
        chainId: record.chainId,
        token: record.contracts.MockToken.address,
        deployBlock: record.deployBlock,
        logChunkBlocks: env.logChunkBlocks, // deposit recovery: same range limit as the trade history
      }),
      network: env.network,
      record,
      provider,
      signatureTtlSeconds: env.signatureTtlSeconds,
      db,
      auth: env.auth,
      relayerAddress: report.relayerAddress,
      roles: {
        admin: () => escrow.getFunction("admin")() as Promise<string>,
        isEmployer: (account) => escrow.getFunction("isEmployer")(account) as Promise<boolean>,
      },
      store,
      career,
    });
    // issuance reconciler: at startup and periodically (never sends transactions)
    const reconcileDeps = { db, store, log: (m: string, d: unknown) => console.error(m, d), now: Date.now, career: career.chain, ipfs: career.ipfs, confirmations: career.confirmations, approvedRetentionDays: career.approvedRetentionDays };
    let reconciling = false;
    const tick = async () => {
      if (reconciling) return;
      reconciling = true;
      try {
        await reconcileAll(reconcileDeps);
        await reconcileRevocations(reconcileDeps);
      } catch (e) {
        console.error("issuance reconciler failed", (e as Error).message);
      } finally {
        reconciling = false;
      }
    };
    await tick();
    await (app.locals.relay as { recover(): Promise<void> }).recover();
    const timer = setInterval(tick, env.career.reconcileSeconds * 1000);
    timer.unref();
    const server = await new Promise<Server>((resolve, reject) => {
      const s = app.listen(env.port, () => resolve(s));
      s.once("error", reject);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : env.port;
    log(`Listening on port ${port}`);
    return {
      server,
      port,
      report,
      async close() {
        clearInterval(timer);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await db.$disconnect();
        provider.destroy();
      },
    };
  } catch (e) {
    await db.$disconnect();
    provider.destroy();
    throw e;
  }
}

async function main() {
  let env: Env;
  try {
    env = loadEnv();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  try {
    const running = await startServer(env);
    const stop = async () => {
      await running.close();
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
