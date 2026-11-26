/**
 * Backend entry point: load and validate the configuration, run the startup checks (chain and
 * deployment record, relayer, DB binding) and only then listen. Any failure stops the process with
 * the reasons (exit code 1). Usage: npm start (reads .env via Node's --env-file).
 */
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { Contract, JsonRpcProvider } from "ethers";
import { createApp } from "./app.js";
import { type Env, loadEnv } from "./config/env.js";
import { loadDeploymentRecord } from "./chain/deployment.js";
import { runStartupChecks, type StartupReport } from "./chain/startup.js";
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

    const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
    const app = createApp({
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
      store: new EvidenceStore(env.storageDir),
    });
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
