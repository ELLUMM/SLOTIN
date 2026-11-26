/**
 * Backend configuration from environment variables (validated at startup; the server refuses to start
 * on any error). Error messages name the variable but never echo its value (RPC URLs and keys are secret).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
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
    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
    LOGIN_EMAIL_FAILURE_LIMIT: z.coerce.number().int().positive().default(10),
    LOGIN_IP_LIMIT: z.coerce.number().int().positive().default(50),
    SIGNUP_IP_LIMIT: z.coerce.number().int().positive().default(20),
    WALLET_NONCE_USER_LIMIT: z.coerce.number().int().positive().default(20),
    // --- evidence files (stage 9) ---
    STORAGE_DIR: z.string().min(1).default("storage"),
    UPLOAD_USER_LIMIT: z.coerce.number().int().positive().default(20),
  })
  .superRefine((v, ctx) => {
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
    }
  });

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
  };
}
