/**
 * HTTP app: GET /health, GET /config, JSON 404 and error handling (stage 7); accounts and wallet
 * linking (stage 8). Feature routes (approvals, postings, relay, history ...) are added in later stages.
 */
import express from "express";
import type { DeploymentRecord } from "../../shared/deployment/verify.js";
import { accountRoutes } from "./auth/routes.js";
import type { AuthConfig, ChainNetwork } from "./config/env.js";
import type { Db } from "./db/client.js";
import { getLatestBlockTime, type BlockSource } from "./chain/time.js";
import { errorHandler, notFound } from "./http/errors.js";
import { walletRoutes } from "./wallet/routes.js";

export interface AppDeps {
  network: ChainNetwork;
  record: DeploymentRecord;
  provider: BlockSource;
  signatureTtlSeconds: number;
  db: Db;
  auth: AuthConfig;
  /** relayer address (cannot be linked as a user wallet) */
  relayerAddress: string;
  /** server time in milliseconds (injected by tests) */
  now?: () => number;
  log?: (message: string, error: unknown) => void;
}

/**
 * Public configuration for the frontend, built only from the deployment record and public settings:
 * chain id, contract addresses and ABIs, the forwarder's EIP-712 domain and the signature validity.
 * Never includes the RPC URL, keys, database settings or other environment values.
 */
export function publicConfig(deps: Pick<AppDeps, "network" | "record" | "signatureTtlSeconds">) {
  const { record } = deps;
  const contract = (name: keyof DeploymentRecord["contracts"]) => ({
    address: record.contracts[name].address,
    abi: record.contracts[name].abi,
  });
  return {
    network: deps.network,
    chainId: record.chainId,
    deployBlock: record.deployBlock,
    contracts: { Forwarder: contract("Forwarder"), MockToken: contract("MockToken"), JobEscrow: contract("JobEscrow") },
    forwarderDomain: {
      name: record.forwarderDomain.name,
      version: record.forwarderDomain.version,
      chainId: record.chainId,
      verifyingContract: record.contracts.Forwarder.address,
    },
    signatureTtlSeconds: deps.signatureTtlSeconds,
  };
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  const config = publicConfig(deps);

  /** Liveness plus the chain's latest block time next to the server time (they may differ locally). */
  app.get("/health", async (_req, res) => {
    const chain = await getLatestBlockTime(deps.provider); // throws ChainTimeUnavailableError -> 503
    res.json({
      status: "ok",
      network: deps.network,
      chainId: deps.record.chainId,
      latestBlock: chain.blockNumber,
      chainTime: chain.timestamp.toString(),
      serverTime: Math.floor(Date.now() / 1000).toString(),
    });
  });

  app.get("/config", (_req, res) => {
    res.json(config);
  });

  const now = deps.now ?? Date.now;
  const { auth, db } = deps;
  app.use(
    accountRoutes({ db, jwtSecret: auth.jwtSecret, jwtExpiresInSeconds: auth.jwtExpiresInSeconds, rateLimit: auth.rateLimit, now }),
  );
  app.use(
    walletRoutes({
      db,
      jwtSecret: auth.jwtSecret,
      appOrigin: auth.appOrigin,
      chainId: deps.record.chainId,
      relayerAddress: deps.relayerAddress,
      walletNonceTtlSeconds: auth.walletNonceTtlSeconds,
      rateLimit: auth.rateLimit,
      now,
    }),
  );

  app.use(notFound);
  app.use(errorHandler(deps.log ?? ((m, e) => console.error(m, e))));
  return app;
}
