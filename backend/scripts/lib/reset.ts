/**
 * Local development reset (DECISIONS.md §11, §16 dev reset / seed). Library behind `npm run dev:reset`; the
 * isolated tests call it with temporary paths and the test node on port 8547.
 *
 * The script NEVER restarts or resets the chain (no hardhat_reset): the user restarts the Hardhat node, and
 * the script only checks that the node is a NEW local chain (block 0, nothing at the recorded addresses).
 *
 * Mode: without DEV_RESET_CONFIRM=localhost-31337 it only prints the plan and the checks and changes nothing.
 * Execution, stopping at the first failure (no automatic rollback, retry or redeploy):
 *   1. checks (all must pass; see preflight)
 *   2. backups, each verified: database (consistent SQLite copy, integrity_check, same row count per table),
 *      deployment records (byte comparison), evidence storage (same file list and SHA-256 per file)
 *   3. deployment through the existing G1 scripts with DEPLOY_FORCE / CAREER_FORCE (they archive and check the
 *      old records themselves, verify the new deployment and only then write the records)
 *   4. the old database files and evidence storage are moved into the archive (never deleted)
 *   5. new database: `prisma migrate deploy` on a new file (no `prisma migrate reset`)
 *   6. backend start checks on the new database (deployment, relayer, CareerSBT; creates the bindings)
 *   7. seed (basic | demo), then the start checks again (bindings matched) and the seed result against the chain
 * DB and record backups cannot bring back the previous chain state: that state ended when the node restarted.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Contract, getAddress, JsonRpcProvider } from "ethers";
import { passwordProblem } from "../../src/auth/password.ts";
import { BACKEND_ROOT, type Env, PUBLIC_HARDHAT_ADDRESSES } from "../../src/config/env.ts";
import { createDb } from "../../src/db/client.ts";
import { startServer } from "../../src/server.ts";
import { loadDeploymentRecord } from "../../src/chain/deployment.ts";
import { loadCareerRecord } from "../../src/chain/career-startup.ts";
import { DEV_DATABASE_FILE, DEV_RPC_URLS, isIsolatedTestRoot, runSeed, SEED_ACCOUNTS, SEED_KINDS, type SeedKind, type SeedResult, TEST_RPC_URL } from "./seed.ts";

export const CONFIRM_VALUE = "localhost-31337";
const CONTRACTS_ROOT = path.resolve(BACKEND_ROOT, "..", "contracts");
export const DEV_RECORD_FILE = path.join(CONTRACTS_ROOT, "deployments", "localhost.json");
export const DEV_CAREER_RECORD_FILE = path.join(CONTRACTS_ROOT, "deployments", "localhost.career.json");
export const DEV_DB_ARCHIVE = path.join(BACKEND_ROOT, "data", "archive");
export const DEV_RECORD_ARCHIVE = path.join(CONTRACTS_ROOT, "deployments", "archive");

export interface ResetPaths {
  databaseFile: string;
  recordFile: string;
  careerRecordFile: string;
  storageDir: string;
  dbArchiveDir: string;
  recordArchiveDir: string;
  /** evidence storage backups and retired storage (inside the DB archive: Git-ignored) */
  storageArchiveDir: string;
}

export interface ResetInput {
  /** dev = the development chain and files; isolated-test = port 8547 and a slotin-reset-test-* directory */
  profile: "dev" | "isolated-test";
  /** the backend configuration (its PORT is checked for a running backend) */
  env: Env;
  /** raw environment, only for key presence checks (values are never printed) */
  source: Record<string, string | undefined>;
  paths: ResetPaths;
  /** isolated-test only: the temporary root every path must be inside */
  testRoot?: string;
  confirm: string | undefined;
  seed: string | undefined;
  seedPassword: string | undefined;
  /** deploys JobEscrow + CareerSBT and writes paths.recordFile / careerRecordFile (dev: the G1 scripts) */
  deploy: (log: (line: string) => void) => Promise<void>;
  /** creates the new database (default: prisma migrate deploy) */
  migrate?: (databaseUrl: string) => Promise<void>;
  now?: Date;
  log?: (line: string) => void;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export class ResetError extends Error {
  constructor(
    message: string,
    readonly step: string,
    readonly backups: string[],
    readonly retired: string[] = [],
  ) {
    super(message);
    this.name = "ResetError";
  }
}

const inside = (root: string, p: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function portOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (open: boolean) => {
      s.destroy();
      resolve(open);
    };
    s.setTimeout(800, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** sha256 of every file below `dir`, keyed by relative path. */
async function fileHashes(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!(await exists(dir))) return out;
  for (const e of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = path.join(e.parentPath, e.name);
    out.set(path.relative(dir, full), createHash("sha256").update(await fs.readFile(full)).digest("hex"));
  }
  return out;
}

async function tableCounts(databaseFile: string): Promise<Map<string, number>> {
  const db = createDb(`file:${databaseFile}`);
  try {
    const tables = await db.$queryRawUnsafe<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const counts = new Map<string, number>();
    for (const t of tables) {
      const [row] = await db.$queryRawUnsafe<{ n: bigint | number }[]>(`SELECT COUNT(*) AS n FROM "${t.name.replace(/"/g, '""')}"`);
      counts.set(t.name, Number(row.n));
    }
    return counts;
  } finally {
    await db.$disconnect();
  }
}

/** The fixed development targets (dev profile) or the temporary test root (isolated-test). */
function targetChecks(input: ResetInput): Check[] {
  const { env, paths } = input;
  const rpc = env.rpcUrl.replace(/\/+$/, "");
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  if (input.profile === "dev") {
    add("RPC = local node 127.0.0.1:8545", DEV_RPC_URLS.includes(rpc), DEV_RPC_URLS.includes(rpc) ? rpc : "RPC_URL is not the local development node");
    add("database = backend/data/local.db", paths.databaseFile === DEV_DATABASE_FILE, paths.databaseFile === DEV_DATABASE_FILE ? "data/local.db" : "DATABASE_URL is not data/local.db");
    add("records = contracts/deployments/localhost(.career).json", paths.recordFile === DEV_RECORD_FILE && paths.careerRecordFile === DEV_CAREER_RECORD_FILE, "DEPLOYMENT_FILE / CAREER_DEPLOYMENT_FILE");
    add("evidence storage inside backend/", inside(BACKEND_ROOT, paths.storageDir), "STORAGE_DIR");
    add("archives = the Git-ignored archive folders", paths.dbArchiveDir === DEV_DB_ARCHIVE && paths.recordArchiveDir === DEV_RECORD_ARCHIVE && inside(DEV_DB_ARCHIVE, paths.storageArchiveDir), "data/archive, deployments/archive");
  } else {
    const root = input.testRoot ?? "";
    const rootOk = root !== "" && isIsolatedTestRoot(root);
    add("isolated test node 127.0.0.1:8547", rpc === TEST_RPC_URL, rpc === TEST_RPC_URL ? rpc : "not the isolated test node");
    add("isolated test root (temporary slotin-reset-test-*)", rootOk, rootOk ? "ok" : "not a temporary test directory");
    const all = Object.values(paths).every((p) => rootOk && inside(root, p));
    add("every path inside the test root", all, all ? "ok" : "a path is outside the test root");
  }
  return checks;
}

export interface Preflight {
  checks: Check[];
  ok: boolean;
  /** what would change (for the plan output) */
  targets: { database: { exists: boolean; tables?: Record<string, number> }; records: { file: string; exists: boolean; address?: string }[]; storageFiles: number };
  seed: SeedKind | null;
}

/** Every refusal condition, evaluated without changing anything. */
export async function preflight(input: ResetInput): Promise<Preflight> {
  const { env, paths, source } = input;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  add("CHAIN_NETWORK = localhost", env.network === "localhost", env.network === "localhost" ? "localhost" : "not localhost");
  // Sepolia settings (key presence / names only; values are never printed)
  const sepolia = [
    source.RELAYER_PRIVATE_KEY !== undefined && source.RELAYER_PRIVATE_KEY !== "" ? "RELAYER_PRIVATE_KEY is set" : null,
    ...(["RPC_URL", "DEPLOYMENT_FILE", "CAREER_DEPLOYMENT_FILE", "DATABASE_URL"] as const).map((k) => (/sepolia/i.test(source[k] ?? "") ? `${k} refers to sepolia` : null)),
    /sepolia/i.test([paths.databaseFile, paths.recordFile, paths.careerRecordFile].join(" ")) ? "a target path refers to sepolia" : null,
  ].filter((x): x is string => x !== null);
  add("no Sepolia settings", sepolia.length === 0, sepolia.length === 0 ? "none" : sepolia.join(", "));
  const targets = targetChecks(input);
  checks.push(...targets);
  // the chain is read only when the targets are the allowed ones (never a node the profile does not allow)
  const targetsOk = targets.every((c) => c.ok) && env.network === "localhost";

  // seed
  const seed = SEED_KINDS.includes(input.seed as SeedKind) ? (input.seed as SeedKind) : null;
  add("seed = basic | demo", seed !== null, seed ?? `"${input.seed ?? ""}" is not basic or demo`);
  const pw = passwordProblem(input.seedPassword ?? "");
  add("SEED_PASSWORD (15+ characters)", pw === null, pw === null ? "set (value not shown)" : input.seedPassword ? pw : "not set");

  // backend must be stopped
  const running = env.port > 0 && (await portOpen(env.port));
  add("backend stopped", env.port > 0 && !running, env.port === 0 ? "PORT must be the backend port" : running ? `port ${env.port} is in use: stop the backend first` : `port ${env.port} free`);

  // chain: reachable, 31337, the default unlocked Hardhat accounts, a NEW chain
  const records: Preflight["targets"]["records"] = [];
  const provider = targetsOk ? new JsonRpcProvider(env.rpcUrl, undefined, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 }) : null;
  if (provider === null) add("chain checks", false, "skipped: the targets are not allowed");
  else try {
    const chainId = Number(await provider.send("eth_chainId", []));
    add("chainId 31337", chainId === 31337, String(chainId));
    const accounts: string[] = await provider.send("eth_accounts", []);
    const defaults = accounts.length >= 20 && accounts.slice(0, 20).every((a, i) => getAddress(a) === getAddress(PUBLIC_HARDHAT_ADDRESSES[i]));
    add("default unlocked Hardhat accounts", defaults, defaults ? `${accounts.length} accounts` : "not the default Hardhat node accounts");
    const block = Number(await provider.send("eth_blockNumber", []));
    const codeAt: string[] = [];
    for (const [file, read] of [
      [paths.recordFile, async () => Object.values((await loadDeploymentRecord(paths.recordFile)).contracts).map((c) => c.address)],
      [paths.careerRecordFile, async () => [(await loadCareerRecord(paths.careerRecordFile)).address]],
    ] as const) {
      const present = await exists(file);
      let addresses: string[] = [];
      if (present) {
        try {
          addresses = await read();
        } catch {
          addresses = [];
        }
      }
      records.push({ file, exists: present, ...(addresses.length > 0 ? { address: addresses.at(-1) } : {}) });
      for (const a of addresses) if ((await provider.getCode(a)) !== "0x") codeAt.push(a);
    }
    add("new chain: block height 0", block === 0, `block ${block}${block === 0 ? "" : ": restart the Hardhat node first (the script never resets it)"}`);
    add("new chain: no code at recorded addresses", codeAt.length === 0, codeAt.length === 0 ? "none" : `${codeAt.length} recorded contracts still exist`);
  } catch (e) {
    add("RPC reachable", false, `local node not reachable (${(e as Error).message.split("\n")[0].slice(0, 80)})`);
  } finally {
    provider.destroy();
  }

  // files are only looked at when they are the allowed targets
  const dbExists = targetsOk && (await exists(paths.databaseFile));
  const tables = dbExists ? Object.fromEntries(await tableCounts(paths.databaseFile)) : undefined;
  const storageFiles = targetsOk ? (await fileHashes(paths.storageDir)).size : 0;
  return { checks, ok: checks.every((c) => c.ok), targets: { database: { exists: dbExists, ...(tables ? { tables } : {}) }, records, storageFiles }, seed };
}

const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export interface ResetResult {
  mode: "plan" | "executed";
  preflight: Preflight;
  backups: string[];
  retired: string[];
  seed?: SeedResult;
  verification?: { binding: string; careerBinding: string; checks: number };
}

async function defaultMigrate(databaseUrl: string) {
  const r = spawnSync(path.join(BACKEND_ROOT, "node_modules", ".bin", "prisma"), ["migrate", "deploy"], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`prisma migrate deploy failed (exit ${r.status})`);
}

/**
 * Plan mode (no confirmation) or the full reset. Throws ResetError at the first failed step; whatever was
 * backed up so far is listed in the error.
 */
export async function runReset(input: ResetInput): Promise<ResetResult> {
  const log = input.log ?? (() => {});
  const pre = await preflight(input);
  if (input.confirm !== CONFIRM_VALUE || !pre.ok) {
    if (input.confirm === CONFIRM_VALUE && !pre.ok) throw new ResetError(`checks failed: ${pre.checks.filter((c) => !c.ok).map((c) => c.name).join("; ")}`, "checks", []);
    return { mode: "plan", preflight: pre, backups: [], retired: [] };
  }
  const { paths, env } = input;
  const stamp = stampOf(input.now ?? new Date());
  const backups: string[] = [];
  const retired: string[] = [];
  let step = "backup";
  const fail = (e: unknown): never => {
    throw new ResetError((e as Error).message, step, [...backups], [...retired]);
  };

  try {
    // 2. backups (nothing has been changed yet)
    await fs.mkdir(paths.dbArchiveDir, { recursive: true });
    await fs.mkdir(paths.recordArchiveDir, { recursive: true });
    if (pre.targets.database.exists) {
      const copy = path.join(paths.dbArchiveDir, `${path.basename(paths.databaseFile, ".db")}-${stamp}-before-dev-reset.db`);
      if (await exists(copy)) throw new Error(`backup ${copy} already exists`);
      const db = createDb(`file:${paths.databaseFile}`);
      try {
        await db.$executeRawUnsafe(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
      } finally {
        await db.$disconnect();
      }
      const check = createDb(`file:${copy}`);
      try {
        const [r] = await check.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
        if (r?.integrity_check !== "ok") throw new Error("database backup failed integrity_check");
      } finally {
        await check.$disconnect();
      }
      const [a, b] = [await tableCounts(paths.databaseFile), await tableCounts(copy)];
      if (a.size !== b.size || [...a].some(([t, n]) => b.get(t) !== n)) throw new Error("database backup row counts differ from the original");
      backups.push(copy);
      log(`backup: database -> ${copy} (integrity ok, ${a.size} tables, same row counts)`);
    }
    for (const file of [paths.recordFile, paths.careerRecordFile]) {
      if (!(await exists(file))) continue;
      const copy = path.join(paths.recordArchiveDir, `${path.basename(file, ".json")}-${stamp}-before-dev-reset.json`);
      await fs.copyFile(file, copy, fs.constants.COPYFILE_EXCL);
      if (!(await fs.readFile(file)).equals(await fs.readFile(copy))) throw new Error(`record backup ${copy} differs from ${file}`);
      backups.push(copy);
      log(`backup: ${path.basename(file)} -> ${copy} (byte comparison ok)`);
    }
    const storageBefore = await fileHashes(paths.storageDir);
    if (storageBefore.size > 0) {
      const copy = path.join(paths.storageArchiveDir, `storage-${stamp}-before-dev-reset`);
      if (await exists(copy)) throw new Error(`backup ${copy} already exists`);
      await fs.cp(paths.storageDir, copy, { recursive: true, errorOnExist: true, force: false });
      const after = await fileHashes(copy);
      if (after.size !== storageBefore.size || [...storageBefore].some(([f, h]) => after.get(f) !== h)) throw new Error("evidence storage backup differs from the original");
      backups.push(copy);
      log(`backup: evidence storage -> ${copy} (${after.size} files, SHA-256 ok)`);
    }

    // 3. deployment (G1 scripts)
    step = "deploy";
    await input.deploy(log);
    const record = await loadDeploymentRecord(paths.recordFile);
    const careerRecord = await loadCareerRecord(paths.careerRecordFile);
    if (record.chainId !== 31337 || careerRecord.chainId !== 31337) throw new Error("new records are not for chain 31337");

    // 4. retire the old database and evidence storage (moved, never deleted)
    step = "retire";
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const f = paths.databaseFile + suffix;
      if (!(await exists(f))) continue;
      const target = path.join(paths.dbArchiveDir, `${path.basename(paths.databaseFile, ".db")}-${stamp}-retired.db${suffix}`);
      await fs.rename(f, target);
      retired.push(target);
    }
    if (await exists(paths.storageDir)) {
      const target = path.join(paths.storageArchiveDir, `storage-${stamp}-retired`);
      await fs.mkdir(paths.storageArchiveDir, { recursive: true });
      await fs.rename(paths.storageDir, target);
      retired.push(target);
    }
    if (retired.length > 0) log(`moved to the archive: ${retired.join(", ")}`);

    // 5. new database
    step = "migrate";
    if (await exists(paths.databaseFile)) throw new Error("database path is not free");
    await (input.migrate ?? defaultMigrate)(`file:${paths.databaseFile}`);
    log("new database: migrations applied");

    // 6. start checks on the new database (bindings are created)
    step = "start-check";
    const checkEnv: Env = { ...env, port: 0 };
    const first = await startServer(checkEnv, (l) => log(`  [start check] ${l}`));
    await first.close();
    if (first.report.binding.status !== "bound") throw new Error(`expected a new deployment binding, got ${first.report.binding.status}`);

    // 7. seed, then the start checks again
    step = "seed";
    const db = createDb(`file:${paths.databaseFile}`);
    const provider = new JsonRpcProvider(env.rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
    let seed: SeedResult;
    try {
      seed = await runSeed({ kind: pre.seed!, db, provider, rpcUrl: env.rpcUrl, databaseUrl: `file:${paths.databaseFile}`, record, careerRecord, password: input.seedPassword, log });
    } finally {
      await db.$disconnect();
    }
    step = "verify";
    try {
      const second = await startServer(checkEnv, (l) => log(`  [start check] ${l}`));
      await second.close();
      if (second.report.binding.status !== "matched") throw new Error("deployment binding not matched after the seed");
      const vdb = createDb(`file:${paths.databaseFile}`);
      try {
        const career = await vdb.careerContractBinding.findUnique({ where: { id: 1 } });
        if (career === null || career.address.toLowerCase() !== careerRecord.address.toLowerCase()) throw new Error("CareerSBT binding missing");
        const users = await vdb.user.findMany({ orderBy: { id: "asc" } });
        const expected = SEED_ACCOUNTS[pre.seed!];
        if (users.length !== expected.length || users.some((u, i) => u.email !== expected[i].email || u.walletAddress === null)) throw new Error("seeded accounts differ from the plan");
        const escrow = new Contract(record.contracts.JobEscrow.address, record.contracts.JobEscrow.abi as never, provider);
        for (const u of users.filter((x) => x.role === "EMPLOYER")) if (!(await escrow.getFunction("isEmployer")(u.walletAddress))) throw new Error(`employer role missing for ${u.email}`);
      } finally {
        await vdb.$disconnect();
      }
      return {
        mode: "executed",
        preflight: pre,
        backups,
        retired,
        seed,
        verification: { binding: "matched", careerBinding: "matched", checks: second.report.deployment.length + second.report.relayer.length },
      };
    } finally {
      provider.destroy();
    }
  } catch (e) {
    if (e instanceof ResetError) throw e;
    return fail(e);
  }
}

/** Recovery guidance printed after a failure or a completed reset (Korean, for the developer). */
export function recoveryText(backups: string[], retired: string[]) {
  return [
    "복구 안내:",
    "  - 이전 블록체인 상태는 Hardhat 노드를 재시작한 시점에 이미 사라졌습니다. DB·배포 기록 백업만으로는 이전 체인 상태를 복구할 수 없습니다.",
    "  - 백업은 이전 데이터 확인·분석용입니다. 백업 DB를 되돌려 놓아도 새 체인과 결속이 맞지 않아 Backend가 시작을 거부합니다(정상 동작).",
    "  - 다시 시도하려면 노드를 다시 재시작한 뒤 dev:reset을 다시 실행하세요. 스크립트는 자동으로 반복·재배포하지 않습니다.",
    ...(backups.length > 0 ? ["  백업:", ...backups.map((b) => `    ${b}`)] : ["  백업: 없음(만들기 전에 중단)"]),
    ...(retired.length > 0 ? ["  보관으로 이동한 원본:", ...retired.map((b) => `    ${b}`)] : []),
  ].join("\n");
}
