/**
 * HTTP app: GET /health, GET /config, JSON 404 and error handling (stage 7); accounts and wallet
 * linking (stage 8); workplace review and evidence files (stage 9); career credential applications,
 * encryption keys and issuances (career credential MVP, DECISIONS.md §15). The stage 9 external career
 * routes (/careers) are no longer mounted. Postings and matching come in M3.
 */
import express from "express";
import type { DeploymentRecord } from "../../shared/deployment/verify.js";
import { accountRoutes } from "./auth/routes.js";
import { WindowCounter } from "./auth/rate-limit.js";
import type { EmployerRoles } from "./chain/employer-roles.js";
import { adminRoutes } from "./modules/admin/routes.js";
import type { HpkeSuite } from "../../shared/career/container.js";
import type { CareerDeploymentRecord } from "../../shared/deployment/career.js";
import type { CareerChain } from "./chain/career.js";
import type { ReviewDeps } from "./modules/common.js";
import type { WorkplaceClassifier } from "./modules/credentials/extract/classifier.js";
import { STATEMENT_PARSERS, type StatementParser } from "./modules/credentials/extract/statement.js";
import { credentialRoutes } from "./modules/credentials/routes.js";
import { revocationRoutes } from "./modules/credentials/revocations.js";
import { postingRoutes } from "./modules/postings/routes.js";
import { relayRoutes, relayService } from "./modules/relay/routes.js";
import { historyRoutes } from "./modules/history/routes.js";
import type { HistoryChain } from "./chain/history.js";
import { DEFAULT_RECENT_LIMIT } from "../../shared/history/aggregate.js";
import type { RelayNetwork } from "./chain/relay.js";
import type { RelayConfig } from "./config/env.js";
import type { JobChain } from "./chain/jobs.js";
import type { CidStore } from "./storage/ipfs.js";
import { workplaceRoutes } from "./modules/workplaces/routes.js";
import type { EvidenceStore } from "./storage/evidence.js";
import { fileRoutes } from "./storage/routes.js";
import type { AuthConfig, ChainNetwork } from "./config/env.js";
import type { Db } from "./db/client.js";
import { getLatestBlockTime, type BlockSource } from "./chain/time.js";
import { errorHandler, notFound } from "./http/errors.js";
import { securityHeaders } from "./http/security-headers.js";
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
  /** on-chain admin() / isEmployer() reads (stage 9) */
  roles: EmployerRoles;
  /** private evidence storage (stage 9) */
  store: EvidenceStore;
  /** JobEscrow reads for postings and hiring (MVP M3) */
  jobs: JobChain;
  /** confirmations required for JobEscrow transactions (default 1) */
  chainConfirmations?: number;
  /** career credential (DECISIONS.md §15) */
  career: {
    record: CareerDeploymentRecord;
    chain: CareerChain;
    ipfs: CidStore;
    /** IPFS gateway URL prefixes (…/ipfs/) for pages; default: this backend's development gateway */
    gateways?: string[];
    hpke: HpkeSuite;
    consentTtlSeconds: number;
    confirmations: number;
    approvedRetentionDays: number;
    /** career PDF extraction: workplace-name classifier (null = none) and form parsers; defaults: none / registered */
    extraction?: { classifier: WorkplaceClassifier | null; parsers?: readonly StatementParser[]; adminLimit?: number };
  };
  /** gas sponsoring (DECISIONS.md §9-9, §16 F); POST /relay is mounted only when set */
  relay?: { net: RelayNetwork; limits: RelayConfig };
  /** trade history, career and certificates (IMPLEMENTATION_PLAN B); the routes are mounted only when set */
  history?: HistoryChain;
  /** server time in milliseconds (injected by tests) */
  now?: () => number;
  log?: (message: string, error: unknown) => void;
}

/**
 * Public configuration for the frontend, built only from the deployment record and public settings:
 * chain id, contract addresses and ABIs, the forwarder's EIP-712 domain and the signature validity.
 * Never includes the RPC URL, keys, database settings or other environment values.
 */
export function publicConfig(deps: Pick<AppDeps, "network" | "record" | "signatureTtlSeconds"> & { career?: Pick<AppDeps["career"], "record" | "ipfs" | "gateways"> }) {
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
    careerSBT:
      deps.career === undefined
        ? null
        : {
            address: deps.career.record.address,
            abi: deps.career.record.abi,
            deployBlock: deps.career.record.deployBlock,
            consentPolicyHash: deps.career.record.consentPolicyHash,
            eip712Domain: { ...deps.career.record.eip712Domain, chainId: deps.career.record.chainId, verifyingContract: deps.career.record.address },
            ipfs: { store: deps.career.ipfs.kind, gateway: "/ipfs/", gateways: deps.career.gateways ?? ["/ipfs/"] },
          },
  };
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  // client address of the IP limits: X-Forwarded-For only from the configured proxies (e.g. Nginx on loopback);
  // Express then takes the nearest address that is not a trusted proxy, so a client-sent header cannot pick it
  if (deps.auth.trustProxy !== undefined) app.set("trust proxy", [...deps.auth.trustProxy]);
  app.use(securityHeaders()); // first: also on 404, JSON parse errors and other error responses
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

  const review: ReviewDeps = {
    db,
    jwtSecret: auth.jwtSecret,
    now,
    roles: deps.roles,
    store: deps.store,
    uploadLimit: new WindowCounter(auth.rateLimit.uploadUser, auth.rateLimit.windowSeconds * 1000, now),
    log: deps.log ?? ((m, e) => console.error(m, e)),
  };
  app.use(workplaceRoutes(review));
  const credentialDeps = {
    ...review,
    career: deps.career.chain,
    ipfs: deps.career.ipfs,
    hpke: deps.career.hpke,
    consentTtlSeconds: deps.career.consentTtlSeconds,
    confirmations: deps.career.confirmations,
    approvedRetentionDays: deps.career.approvedRetentionDays,
    extraction: {
      classifier: deps.career.extraction?.classifier ?? null,
      parsers: deps.career.extraction?.parsers ?? STATEMENT_PARSERS,
      now,
      limit: new WindowCounter(deps.career.extraction?.adminLimit ?? 30, auth.rateLimit.windowSeconds * 1000, now),
    },
  };
  app.use(credentialRoutes(credentialDeps));
  app.use(revocationRoutes(credentialDeps));
  // the relay service is built first: deposit recovery re-checks unclear relay outcomes with it (never sends)
  const relayDeps =
    deps.relay === undefined
      ? undefined
      : {
          ...review,
          net: deps.relay.net,
          limits: deps.relay.limits,
          jobs: deps.jobs,
          career: deps.career.chain,
          ...(deps.history === undefined ? {} : { history: deps.history }),
          signatureTtlSeconds: deps.signatureTtlSeconds,
          confirmations: deps.chainConfirmations ?? 1,
          contracts: {
            JobEscrow: { address: deps.record.contracts.JobEscrow.address, abi: deps.record.contracts.JobEscrow.abi as unknown[] },
            MockToken: { address: deps.record.contracts.MockToken.address, abi: deps.record.contracts.MockToken.abi as unknown[] },
            CareerSBT: { address: deps.career.record.address, abi: deps.career.record.abi },
          },
        };
  const relay = relayDeps === undefined ? undefined : relayService(relayDeps);
  app.use(
    postingRoutes({
      ...review,
      jobs: deps.jobs,
      career: deps.career.chain,
      ...(deps.history === undefined ? {} : { history: deps.history }),
      ...(relay === undefined ? {} : { refreshRelay: relay.refresh }),
      confirmations: deps.chainConfirmations ?? 1,
    }),
  );
  if (relayDeps !== undefined && relay !== undefined) {
    app.locals.relay = relay;
    app.use(relayRoutes(relayDeps, relay));
  }
  if (deps.history !== undefined) app.use(historyRoutes({ ...review, history: deps.history, career: deps.career.chain, network: deps.network, recentLimit: DEFAULT_RECENT_LIMIT }));
  app.use(adminRoutes(review));
  app.use(fileRoutes(review));

  app.use(notFound);
  app.use(errorHandler(deps.log ?? ((m, e) => console.error(m, e))));
  return app;
}
