/**
 * Backend configuration from environment variables (validated at startup; the server refuses to start
 * on any error). Error messages name the variable but never echo its value (RPC URLs and keys are secret).
 */
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEther, parseUnits, Wallet } from "ethers";
import { z } from "zod";

/** backend/ directory: relative paths in the configuration are resolved from here. */
export const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Addresses of the 20 default Hardhat development accounts. Their private keys are publicly known, so a
 * key controlling one of them must never be used outside localhost. (Only addresses are listed here.)
 */
export const PUBLIC_HARDHAT_ADDRESSES: readonly string[] = [
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
  "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
  "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
  "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
  "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
  "0x71bE63f3384f5fb98995898A86B02Fb2426c5788",
  "0xFABB0ac9d68B0B445fB7357272Ff202C5651694a",
  "0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec",
  "0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097",
  "0xcd3B766CCDd6AE721141F452C550Ca635964ce71",
  "0x2546BcD3c84621e976D8185a91A922aE77ECEc30",
  "0xbDA5747bFD65F08deb54cb465eB87D40e51B197E",
  "0xdD2FD4581271e230360230F9337D5c0430Bf44C0",
  "0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199",
];

/** True if `privateKey` controls one of the public Hardhat development accounts. */
export function isPublicHardhatKey(privateKey: string, known: readonly string[] = PUBLIC_HARDHAT_ADDRESSES): boolean {
  const address = new Wallet(privateKey).address.toLowerCase();
  return known.some((a) => a.toLowerCase() === address);
}

const schema = (publicAddresses: readonly string[]) => z
  .object({
    PORT: z.coerce.number().int().min(0).max(65535).default(4000), // 0 = any free port (tests)
    CHAIN_NETWORK: z.enum(["localhost", "sepolia"]),
    RPC_URL: z.url({ protocol: /^https?$/ }),
    DEPLOYMENT_FILE: z.string().min(1),
    DATABASE_URL: z.string().regex(/^file:.+/, "must be a file: URL (SQLite)"),
    RELAYER_ACCOUNT_INDEX: z.coerce.number().int().min(0).optional(),
    RELAYER_PRIVATE_KEY: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be 0x followed by 64 hex digits")
      .optional(),
    SIGNATURE_TTL_SECONDS: z.coerce.number().int().positive().default(600),
    // trade history: eth_getLogs block range per request (0 = no limit; default: localhost 0, sepolia 2000)
    LOG_CHUNK_BLOCKS: z.coerce.number().int().min(0).max(1_000_000).optional(),
    // --- authentication and wallet linking (stage 8) ---
    JWT_SECRET: z
      .string()
      .refine((s) => Buffer.byteLength(s, "utf8") >= 32, "must be a random secret of at least 32 bytes"),
    JWT_EXPIRES_IN: z
      .string()
      .regex(/^[1-9][0-9]*[smhd]$/, "must be a positive duration such as 2h, 90m, 3600s or 1d")
      .default("2h"),
    APP_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine((s) => URL.canParse(s) && new URL(s).origin === s, "must be an origin only: scheme://host[:port], no path or trailing slash"),
    WALLET_NONCE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    /**
     * Reverse proxies whose X-Forwarded-For is trusted for the client address of the IP limits (Express
     * "trust proxy"): "loopback" (Nginx on the same host) or comma-separated IP addresses / CIDR ranges.
     * Unset = no proxy is trusted and the TCP peer address is used (localhost development).
     */
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((s) => (s === undefined ? undefined : s.split(",").map((x) => x.trim()).filter(Boolean)))
      .refine((list) => list === undefined || (list.length > 0 && list.every(isTrustedProxy)), "must be loopback, linklocal, uniquelocal or IP addresses / CIDR ranges (never a hop count or 'true')"),
    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
    LOGIN_EMAIL_FAILURE_LIMIT: z.coerce.number().int().positive().default(10),
    LOGIN_IP_LIMIT: z.coerce.number().int().positive().default(50),
    SIGNUP_IP_LIMIT: z.coerce.number().int().positive().default(20),
    WALLET_NONCE_USER_LIMIT: z.coerce.number().int().positive().default(20),
    // --- evidence files (stage 9) ---
    STORAGE_DIR: z.string().min(1).default("storage"),
    UPLOAD_USER_LIMIT: z.coerce.number().int().positive().default(20),
    // --- career credential (DECISIONS.md §15) ---
    /** CareerSBT record written by contracts/scripts/deploy-career.ts (default on localhost below) */
    CAREER_DEPLOYMENT_FILE: z.string().min(1).optional(),
    /** IPFS adapter: memory (development, lost on restart) or pinata (Pinata v3 Files API, public network) */
    IPFS_STORE: z.enum(["memory", "pinata"]).default("memory"),
    /** Pinata API JWT (only with IPFS_STORE=pinata; keep it in .env only) */
    PINATA_JWT: z.string().min(20).optional(),
    /** dedicated Pinata gateway origin, e.g. https://example.mypinata.cloud (only with IPFS_STORE=pinata) */
    IPFS_GATEWAY_URL: z.url({ protocol: /^https$/ }).optional(),
    /** public IPFS gateways (comma separated https origins) offered to pages for reading without SlotIn */
    IPFS_PUBLIC_GATEWAYS: z.string().default("https://ipfs.io,https://dweb.link"),
    CONSENT_TTL_SECONDS: z.coerce.number().int().positive().default(7 * 86400),
    /** blocks a CareerSBT registration needs (default: 1 on localhost, 2 on sepolia) */
    CAREER_CONFIRMATIONS: z.coerce.number().int().min(1).optional(),
    /** blocks a JobEscrow transaction (posting activation) needs (default: 1 on localhost, 2 on sepolia) */
    CHAIN_CONFIRMATIONS: z.coerce.number().int().min(1).optional(),
    APPROVED_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
    CAREER_RECONCILE_SECONDS: z.coerce.number().int().positive().default(15),
    // --- gas sponsoring (DECISIONS.md §9-9, §16; operating limits, not contract limits) ---
    /** sponsored requests per user per rolling 24 h (settlement / payout calls and faucet counted separately) */
    RELAY_WORKER_DAILY_LIMIT: z.coerce.number().int().min(0).default(30),
    RELAY_EMPLOYER_DAILY_LIMIT: z.coerce.number().int().min(0).default(50),
    /** sponsored faucet calls per account per rolling 24 h */
    RELAY_FAUCET_DAILY_LIMIT: z.coerce.number().int().min(0).default(1),
    /** fee caps (gwei): a request is refused while the network fee is above them */
    RELAY_MAX_FEE_GWEI: z.coerce.number().positive().default(100),
    RELAY_MAX_PRIORITY_FEE_GWEI: z.coerce.number().positive().default(2),
    /** platform spend cap per rolling 24 h in ETH (sum of the worst case of pending + actual cost of sent requests) */
    RELAY_DAILY_BUDGET_ETH: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/, "must be a decimal ETH amount").default("0.5"),
    RELAY_RECEIPT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(120),
    // --- career PDF extraction (admin review aid, 2026-11-29); only workplace names go to the LLM ---
    /** Gemini API key (backend .env only, never logged); unset = extraction without category classification */
    GEMINI_API_KEY: z.string().min(20).optional(),
    /** Gemini model id (free tier; never switched to a paid model automatically) */
    GEMINI_MODEL: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,80}$/, "must be a Gemini model id").default("gemini-3.1-flash-lite"),
    /** timeout of one classification request */
    LLM_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(120).default(20),
    /** extraction requests per admin per rate-limit window */
    EXTRACT_ADMIN_LIMIT: z.coerce.number().int().min(1).default(30),
  })
  .superRefine((v, ctx) => {
    if (v.IPFS_STORE === "pinata") {
      if (v.PINATA_JWT === undefined) ctx.addIssue({ code: "custom", path: ["PINATA_JWT"], message: "required with IPFS_STORE=pinata" });
      if (v.IPFS_GATEWAY_URL === undefined) ctx.addIssue({ code: "custom", path: ["IPFS_GATEWAY_URL"], message: "required with IPFS_STORE=pinata (dedicated gateway origin)" });
    } else if (v.PINATA_JWT !== undefined) {
      ctx.addIssue({ code: "custom", path: ["PINATA_JWT"], message: "only used with IPFS_STORE=pinata" });
    }
    for (const g of v.IPFS_PUBLIC_GATEWAYS.split(",").map((x) => x.trim()).filter(Boolean)) {
      if (!URL.canParse(g) || new URL(g).protocol !== "https:" || new URL(g).origin !== g) {
        ctx.addIssue({ code: "custom", path: ["IPFS_PUBLIC_GATEWAYS"], message: `not an https origin: ${g}` });
      }
    }
    if (v.CHAIN_NETWORK === "localhost") {
      if (v.RELAYER_ACCOUNT_INDEX === undefined) {
        ctx.addIssue({ code: "custom", path: ["RELAYER_ACCOUNT_INDEX"], message: "required on localhost (unlocked node account index)" });
      }
      if (v.RELAYER_PRIVATE_KEY !== undefined) {
        ctx.addIssue({ code: "custom", path: ["RELAYER_PRIVATE_KEY"], message: "not used on localhost: no key is stored for local accounts" });
      }
    } else {
      if (v.RELAYER_PRIVATE_KEY === undefined) {
        ctx.addIssue({ code: "custom", path: ["RELAYER_PRIVATE_KEY"], message: "required outside localhost (dedicated gas-only wallet)" });
      } else if (isPublicHardhatKey(v.RELAYER_PRIVATE_KEY, publicAddresses)) {
        ctx.addIssue({ code: "custom", path: ["RELAYER_PRIVATE_KEY"], message: "is a public Hardhat development key; use a dedicated wallet" });
      }
      if (v.RELAYER_ACCOUNT_INDEX !== undefined) {
        ctx.addIssue({ code: "custom", path: ["RELAYER_ACCOUNT_INDEX"], message: "only used on localhost" });
      }
      if (v.CAREER_DEPLOYMENT_FILE === undefined) {
        ctx.addIssue({ code: "custom", path: ["CAREER_DEPLOYMENT_FILE"], message: "required outside localhost" });
      }
    }
  });

/** One TRUST_PROXY entry: an Express subnet name, an IP address or a CIDR range (no "true", no hop counts). */
export function isTrustedProxy(entry: string): boolean {
  if (["loopback", "linklocal", "uniquelocal"].includes(entry)) return true;
  const [addr, prefix, extra] = entry.split("/");
  const version = isIP(addr);
  if (version === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  if (!/^[0-9]{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

export type ChainNetwork = "localhost" | "sepolia";

export type Relayer =
  | { kind: "node-account"; index: number }
  | { kind: "private-key"; privateKey: string };

/** Authentication and wallet-linking settings (stage 8). All times are server time. */
export interface AuthConfig {
  /** HS256 key (never logged or returned) */
  jwtSecret: string;
  /** JWT validity in seconds (JWT_EXPIRES_IN, default 2h) */
  jwtExpiresInSeconds: number;
  /** origin the wallet-link message is bound to (ERC-4361 scheme, domain and URI) */
  appOrigin: string;
  walletNonceTtlSeconds: number;
  /** trusted reverse proxies (Express "trust proxy"); undefined = TCP peer address only */
  trustProxy?: readonly string[];
  rateLimit: {
    windowSeconds: number;
    /** failed logins per email per window */
    loginEmailFailures: number;
    /** login requests per client IP per window */
    loginIp: number;
    /** signup requests per client IP per window */
    signupIp: number;
    /** wallet nonce requests per user per window */
    walletNonceUser: number;
    /** evidence upload requests per user per window (stage 9) */
    uploadUser: number;
  };
}

const DURATION_UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 } as const;

/** "2h" -> 7200 (format checked by the schema). */
export function durationSeconds(value: string): number {
  const unit = value.slice(-1) as keyof typeof DURATION_UNIT_SECONDS;
  return Number(value.slice(0, -1)) * DURATION_UNIT_SECONDS[unit];
}

export interface Env {
  port: number;
  network: ChainNetwork;
  rpcUrl: string;
  /** absolute path of the deployment record */
  deploymentFile: string;
  /** SQLite URL with an absolute path: file:/... */
  databaseUrl: string;
  relayer: Relayer;
  signatureTtlSeconds: number;
  auth: AuthConfig;
  /** absolute path of the private evidence storage directory (stage 9; never served statically) */
  storageDir: string;
  /** confirmations required for JobEscrow transactions (posting activation) */
  chainConfirmations: number;
  career: CareerConfig;
  relay: RelayConfig;
  /** trade history reads (IMPLEMENTATION_PLAN B): eth_getLogs block range per request, 0 = no limit */
  logChunkBlocks: number;
  extraction: ExtractionConfig;
}

/** Career PDF extraction (admin review aid): optional workplace-name classification by an LLM. */
export interface ExtractionConfig {
  /** Gemini API key; undefined = no classification (never logged or returned) */
  geminiApiKey?: string;
  geminiModel: string;
  llmTimeoutMs: number;
  /** extraction requests per admin per rate-limit window */
  adminLimit: number;
}

/** Gas sponsoring limits (DECISIONS.md §9-9, §16). */
export interface RelayConfig {
  workerDailyLimit: number;
  employerDailyLimit: number;
  faucetDailyLimit: number;
  maxFeePerGasWei: bigint;
  maxPriorityFeePerGasWei: bigint;
  dailyBudgetWei: bigint;
  receiptTimeoutMs: number;
}

/** default relay limits (tests and code paths without an environment) */
export const DEFAULT_RELAY: RelayConfig = {
  workerDailyLimit: 30,
  employerDailyLimit: 50,
  faucetDailyLimit: 1,
  maxFeePerGasWei: parseUnits("100", "gwei"),
  maxPriorityFeePerGasWei: parseUnits("2", "gwei"),
  dailyBudgetWei: parseEther("0.5"),
  receiptTimeoutMs: 120_000,
};

/** Career credential settings (DECISIONS.md §15). */
export interface CareerConfig {
  /** absolute path of the CareerSBT deployment record */
  deploymentFile: string;
  ipfsStore: "memory" | "pinata";
  /** Pinata JWT and dedicated gateway origin (IPFS_STORE=pinata only) */
  pinataJwt?: string;
  gatewayUrl?: string;
  /** public IPFS gateway origins for reading without SlotIn */
  publicGateways: string[];
  consentTtlSeconds: number;
  confirmations: number;
  approvedRetentionDays: number;
  reconcileSeconds: number;
}

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "EnvError";
  }
}

/** `file:` URLs are resolved against the backend directory (same rule as prisma.config.ts). */
export function resolveSqliteUrl(url: string): string {
  const file = url.slice("file:".length);
  return `file:${path.isAbsolute(file) ? file : path.resolve(BACKEND_ROOT, file)}`;
}

/**
 * Parses and validates the configuration (defaults to process.env). Throws EnvError.
 * `publicAddresses` is only overridden by tests (to check the refusal without a real public key).
 */
export function loadEnv(
  source: Record<string, string | undefined> = process.env,
  { publicAddresses = PUBLIC_HARDHAT_ADDRESSES }: { publicAddresses?: readonly string[] } = {},
): Env {
  // empty strings count as unset (e.g. "RELAYER_PRIVATE_KEY=" in .env)
  const input = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = schema(publicAddresses).safeParse(input);
  if (!parsed.success) {
    // message only: zod messages do not contain the rejected values
    throw new EnvError(parsed.error.issues.map((i) => `${i.path.join(".") || "(env)"}: ${i.message}`));
  }
  const v = parsed.data;
  return {
    port: v.PORT,
    network: v.CHAIN_NETWORK,
    rpcUrl: v.RPC_URL,
    deploymentFile: path.resolve(BACKEND_ROOT, v.DEPLOYMENT_FILE),
    databaseUrl: resolveSqliteUrl(v.DATABASE_URL),
    relayer:
      v.CHAIN_NETWORK === "localhost"
        ? { kind: "node-account", index: v.RELAYER_ACCOUNT_INDEX! }
        : { kind: "private-key", privateKey: v.RELAYER_PRIVATE_KEY! },
    signatureTtlSeconds: v.SIGNATURE_TTL_SECONDS,
    auth: {
      jwtSecret: v.JWT_SECRET,
      jwtExpiresInSeconds: durationSeconds(v.JWT_EXPIRES_IN),
      appOrigin: v.APP_ORIGIN,
      walletNonceTtlSeconds: v.WALLET_NONCE_TTL_SECONDS,
      trustProxy: v.TRUST_PROXY,
      rateLimit: {
        windowSeconds: v.RATE_LIMIT_WINDOW_SECONDS,
        loginEmailFailures: v.LOGIN_EMAIL_FAILURE_LIMIT,
        loginIp: v.LOGIN_IP_LIMIT,
        signupIp: v.SIGNUP_IP_LIMIT,
        walletNonceUser: v.WALLET_NONCE_USER_LIMIT,
        uploadUser: v.UPLOAD_USER_LIMIT,
      },
    },
    storageDir: path.resolve(BACKEND_ROOT, v.STORAGE_DIR),
    chainConfirmations: v.CHAIN_CONFIRMATIONS ?? (v.CHAIN_NETWORK === "sepolia" ? 2 : 1),
    logChunkBlocks: v.LOG_CHUNK_BLOCKS ?? (v.CHAIN_NETWORK === "sepolia" ? 2000 : 0),
    relay: {
      workerDailyLimit: v.RELAY_WORKER_DAILY_LIMIT,
      employerDailyLimit: v.RELAY_EMPLOYER_DAILY_LIMIT,
      faucetDailyLimit: v.RELAY_FAUCET_DAILY_LIMIT,
      maxFeePerGasWei: parseUnits(String(v.RELAY_MAX_FEE_GWEI), "gwei"),
      maxPriorityFeePerGasWei: parseUnits(String(v.RELAY_MAX_PRIORITY_FEE_GWEI), "gwei"),
      dailyBudgetWei: parseEther(v.RELAY_DAILY_BUDGET_ETH),
      receiptTimeoutMs: v.RELAY_RECEIPT_TIMEOUT_SECONDS * 1000,
    },
    career: {
      deploymentFile: path.resolve(BACKEND_ROOT, v.CAREER_DEPLOYMENT_FILE ?? "../contracts/deployments/localhost.career.json"),
      ipfsStore: v.IPFS_STORE,
      pinataJwt: v.PINATA_JWT,
      gatewayUrl: v.IPFS_GATEWAY_URL,
      publicGateways: v.IPFS_PUBLIC_GATEWAYS.split(",").map((x) => x.trim()).filter(Boolean),
      consentTtlSeconds: v.CONSENT_TTL_SECONDS,
      confirmations: v.CAREER_CONFIRMATIONS ?? (v.CHAIN_NETWORK === "sepolia" ? 2 : 1),
      approvedRetentionDays: v.APPROVED_RETENTION_DAYS,
      reconcileSeconds: v.CAREER_RECONCILE_SECONDS,
    },
    extraction: {
      geminiApiKey: v.GEMINI_API_KEY,
      geminiModel: v.GEMINI_MODEL,
      llmTimeoutMs: v.LLM_TIMEOUT_SECONDS * 1000,
      adminLimit: v.EXTRACT_ADMIN_LIMIT,
    },
  };
}
